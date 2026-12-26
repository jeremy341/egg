#!/bin/sh
# Restore an Egg SQLite backup while preserving the database currently on disk.
#
#   sh deploy/restore.sh backups/egg-<time>.db.gz
#   sh deploy/restore.sh backups/egg-<time>.db.gz --dry-run

set -eu
umask 077

ROOT=$(cd "$(dirname "$0")/.." && pwd)

usage() {
  echo "usage: sh deploy/restore.sh <backup.db.gz> [--yes] [--dry-run] [--skip-verify]" >&2
}

backup_input=
yes=0
dry_run=0
skip_verify=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --yes) yes=1 ;;
    --dry-run) dry_run=1 ;;
    --skip-verify) skip_verify=1 ;;
    --*) echo "Unknown option: $1" >&2; usage; exit 2 ;;
    *)
      if [ -n "$backup_input" ]; then
        echo "Expected one backup file." >&2
        usage
        exit 2
      fi
      backup_input=$1
      ;;
  esac
  shift
done

if [ -z "$backup_input" ]; then
  echo "Missing backup file." >&2
  usage
  exit 2
fi
case "$backup_input" in
  *.db.gz) ;;
  *) echo "The backup must be a .db.gz file: $backup_input" >&2; exit 2 ;;
esac
if [ ! -f "$backup_input" ]; then
  echo "Backup not found: $backup_input" >&2
  exit 1
fi
backup_dir=$(cd "$(dirname "$backup_input")" && pwd)
backup_file=$backup_dir/$(basename "$backup_input")

# Verify before checking the live database or changing any files. --skip-verify
# is an explicit override for backups that cannot be checked on this machine.
if [ "$skip_verify" = 1 ]; then
  echo "Skipping backup verification (--skip-verify)."
elif command -v node >/dev/null 2>&1; then
  echo "Verifying $backup_file"
  if (cd "$ROOT/web" && node scripts/verify-backup.mjs "$backup_file"); then
    :
  else
    verify_status=$?
    echo "Backup verification failed (exit $verify_status); restore stopped. Use --skip-verify only if you intend to proceed anyway." >&2
    exit "$verify_status"
  fi
else
  echo "Node.js is unavailable; skipping backup verification."
fi

strip_value() {
  _v=$(printf '%s' "$1" | tr -d '\r')
  case "$_v" in
    \"*\") _v=${_v#\"}; _v=${_v%\"} ;;
    "'"*"'") _v=${_v#"'"}; _v=${_v%"'"} ;;
  esac
  printf '%s' "$_v"
}

env_value() {
  [ -f "$ROOT/.env" ] || return 0
  _raw=$(sed -n "s/^$1=//p" "$ROOT/.env" | tail -n 1)
  strip_value "$_raw"
}

local_env_value() {
  [ -f "$ROOT/web/.env.local" ] || return 0
  _raw=$(sed -n "s/^$1=//p" "$ROOT/web/.env.local" | tail -n 1)
  strip_value "$_raw"
}

if [ -z "${EGG_DB:-}" ]; then
  data_dir=$(env_value EGG_DATA_DIR)
  configured_url=${DATABASE_URL:-$(env_value DATABASE_URL)}
  [ -n "$configured_url" ] || configured_url=$(local_env_value DATABASE_URL)
  if [ -n "$data_dir" ]; then
    case "$configured_url" in
      ''|file:/data/egg.db) ;;
      *) echo "DATABASE_URL is not the default; set EGG_DB to the actual database path." >&2; exit 1 ;;
    esac
    EGG_DB=$data_dir/egg.db
  else
    case "$configured_url" in
      ''|file:./data/egg.db) ;;
      *) echo "DATABASE_URL is not the default; set EGG_DB to the actual database path." >&2; exit 1 ;;
    esac
    EGG_DB=$ROOT/web/data/egg.db
  fi
fi
case "$EGG_DB" in
  /*) ;;
  *) EGG_DB=$(pwd)/$EGG_DB ;;
esac

# If Docker is present, require Compose to prove that the app and the worker are stopped:
# both write the database. When Docker is absent the operator must explicitly confirm that
# they stopped Egg.
if command -v docker >/dev/null 2>&1; then
  for service in app worker; do
    if containers=$(cd "$ROOT" && docker compose ps -q "$service"); then
      :
    else
      docker_status=$?
      echo "Could not check docker compose ps; refusing to restore (exit $docker_status)." >&2
      exit "$docker_status"
    fi
    if [ -n "$containers" ]; then
      echo "The $service container is running. Stop Egg before restoring: docker compose stop app worker" >&2
      exit 1
    fi
  done
else
  if [ "$yes" != 1 ]; then
    echo "Docker is unavailable. Stop Egg yourself and rerun with --yes." >&2
    exit 1
  fi
  echo "Docker is unavailable; --yes confirms Egg is stopped."
fi

db_dir=$(dirname "$EGG_DB")
db_name=$(basename "$EGG_DB")
stamp=$(date -u +%Y%m%dT%H%M%SZ)
before=$db_dir/$db_name.before-restore-$stamp
before_wal=$before-wal
before_shm=$before-shm
# A rollback journal left by the old database would be replayed into the restored one.
before_journal=$before-journal
temp=$db_dir/.$db_name.restore-$$.partial

for path in "$before" "$before_wal" "$before_shm" "$before_journal"; do
  if [ -e "$path" ]; then
    echo "Restore archive already exists: $path. Refusing to overwrite it." >&2
    exit 1
  fi
done

print_next_steps() {
  echo "Next steps:"
  # The containers run as uid 1000, and the restored file is readable by its owner only.
  if [ "$(id -u)" != 1000 ]; then
    echo "  Give the database to Egg: sudo chown 1000:1000 \"$EGG_DB\""
  fi
  echo "  Start Egg: docker compose up -d"
  echo "  Open your Egg address and check /login."
}

if [ "$dry_run" = 1 ]; then
  echo "Dry run; no files changed."
  if [ -f "$EGG_DB" ]; then
    echo "Would move the current database to $before"
  else
    echo "No current database at $EGG_DB; none will be archived."
  fi
  if [ -f "$EGG_DB-wal" ]; then echo "Would preserve the current WAL as $before_wal"; fi
  if [ -f "$EGG_DB-shm" ]; then echo "Would preserve the current SHM as $before_shm"; fi
  if [ -f "$EGG_DB-journal" ]; then echo "Would preserve the current journal as $before_journal"; fi
  echo "Would decompress $backup_file into $EGG_DB"
  echo "Would remove stale $EGG_DB-wal, $EGG_DB-shm and $EGG_DB-journal files"
  print_next_steps
  exit 0
fi

mkdir -p "$db_dir"
( set -C; : > "$temp" ) || {
  echo "Refusing to reuse existing temporary restore file $temp" >&2
  exit 1
}
cleanup() {
  if [ -n "$temp" ]; then rm -f "$temp"; fi
  return 0
}
trap cleanup 0
trap 'exit 130' INT
trap 'exit 143' TERM

if gzip -dc "$backup_file" > "$temp"; then
  :
else
  gzip_status=$?
  echo "Could not decompress $backup_file; the current database was not moved." >&2
  exit "$gzip_status"
fi
if [ ! -s "$temp" ]; then
  echo "The decompressed backup is empty; the current database was not moved." >&2
  exit 1
fi

if [ -f "$EGG_DB" ]; then
  mv "$EGG_DB" "$before"
  echo "Preserved the current database at $before"
fi
if [ -f "$EGG_DB-wal" ]; then
  mv "$EGG_DB-wal" "$before_wal"
  echo "Preserved the current WAL at $before_wal"
fi
if [ -f "$EGG_DB-shm" ]; then
  mv "$EGG_DB-shm" "$before_shm"
  echo "Preserved the current SHM at $before_shm"
fi
if [ -f "$EGG_DB-journal" ]; then
  mv "$EGG_DB-journal" "$before_journal"
  echo "Preserved the current journal at $before_journal"
fi

mv "$temp" "$EGG_DB"
temp=
rm -f "$EGG_DB-wal" "$EGG_DB-shm" "$EGG_DB-journal"
echo "Restored $backup_file to $EGG_DB"
print_next_steps
