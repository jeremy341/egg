#!/bin/sh
# Install Egg on a Linux server that has Docker, from a checkout of this repository.
#
#   sh deploy/install.sh --domain egg.example.com --signin password
#
# What it does, in order:
#   1. checks the inputs (nothing is written yet)
#   2. checks Docker, the Compose plugin, the Docker daemon and the data folder
#   3. writes .env in the repository root (mode 600), with a generated APP_SECRET
#   4. creates the data folder (root only; see below)
#   5. runs `docker compose up -d --build`
#   6. waits, up to 120 s, for the app's compose healthcheck (GET /api/health in the app container)
#   7. prints the address and how to get the first-administrator setup token from the log
#
# Options. Each has an environment variable too; a flag wins over its variable:
#   --domain HOST      public host name, for example egg.example.com     (EGG_DOMAIN)
#   --signin METHOD    oidc | password | hackclub | local                (EGG_SIGNIN)
#   --data-dir PATH    absolute database folder                          (EGG_DATA_DIR, default /srv/egg/data)
#   --cron-backup      add a daily deploy/backup.sh line to your crontab (off by default)
#   --force            replace an existing .env. The old file is kept beside it, and its APP_SECRET is reused
#                      so the saved keys in the database stay readable.
#   --yes              never ask; every value must come from a flag or the environment
#   --dry-run          print every step and change nothing
#   -h, --help         show this help
#
# Sign-in values come from the environment, never from flags, so secrets do not reach shell history or ps:
#   oidc      AUTH_OIDC_ISSUER (https://...), AUTH_OIDC_CLIENT_ID, AUTH_OIDC_CLIENT_SECRET (all three),
#             optional AUTH_OIDC_NAME and AUTH_OIDC_ALLOWED_DOMAINS
#   hackclub  HACKCLUB_CLIENT_ID, HACKCLUB_CLIENT_SECRET
#   password  nothing: writes PASSWORD_ACCOUNTS=1
#   local     nothing: writes LOCAL_MODE=1 and a generated LOCAL_MODE_SECRET. One owner, and anyone who can
#             reach the site is that owner, so put the site behind your own access control.
#
# This script never installs system packages. When something is missing it prints what is missing and how to
# install it, then stops. It never prints a secret: APP_SECRET is reported as generated, not shown.
#
# The Docker steps have not been run end to end on a real server. The dry-run path is what is tested.

set -eu
umask 077

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
ENV_FILE=$ROOT/.env

DOMAIN=${EGG_DOMAIN:-}
SIGNIN=${EGG_SIGNIN:-}
DATA_DIR=${EGG_DATA_DIR:-/srv/egg/data}
CRON_BACKUP=0
FORCE=0
ASSUME_YES=0
DRY_RUN=0
PROBLEMS=0
ANSWER=

die() {
  printf 'install.sh: %s\n' "$*" >&2
  exit 1
}

# A missing prerequisite. A dry run goes on to show the whole plan; a real run stops after the checks.
missing() {
  PROBLEMS=$((PROBLEMS + 1))
  printf '  MISSING  %s\n' "$*" >&2
}

usage() {
  cat <<'EOF'
Usage: sh deploy/install.sh [options]

  --domain HOST      public host name, for example egg.example.com   (EGG_DOMAIN)
  --signin METHOD    oidc | password | hackclub | local              (EGG_SIGNIN)
  --data-dir PATH    absolute database folder (default /srv/egg/data) (EGG_DATA_DIR)
  --cron-backup      add a daily backup line to your crontab
  --force            replace an existing .env (the old file is kept beside it)
  --yes              do not ask; every value must come from a flag or the environment
  --dry-run          print the steps and change nothing
  -h, --help         this help

Sign-in values are read from the environment: see the header of deploy/install.sh.
EOF
}

need_value() {
  if [ "$#" -lt 2 ] || [ -z "$2" ]; then
    die "$1 needs a value"
  fi
}

can_ask() {
  [ -t 0 ] && [ "$ASSUME_YES" -eq 0 ]
}

# Reads one line into ANSWER (a global, so no subshell is needed).
ask() {
  printf '%s' "$1" >&2
  IFS= read -r ANSWER || ANSWER=
}

# Fail with the name of the variable if its value has characters this script will not write.
is_value() {
  printf '%s' "$2" | grep -Eq "$3" || die "$1 has characters this installer does not write. Put it in .env by hand."
}

require_env() {
  _missing=
  for _name in "$@"; do
    eval "_value=\${$_name:-}"
    [ -n "$_value" ] || _missing="$_missing $_name"
  done
  [ -z "$_missing" ] || die "--signin $SIGNIN needs these environment variables set:$_missing"
}

# 48 characters from /dev/urandom, letters and digits only, so the value is safe in .env without quoting.
new_secret() {
  _secret=$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 48)
  [ "$(printf '%s' "$_secret" | wc -c | tr -d ' ')" -eq 48 ] || die "could not read random bytes from /dev/urandom"
  printf '%s' "$_secret"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --domain) need_value "$@"; DOMAIN=$2; shift 2 ;;
    --signin) need_value "$@"; SIGNIN=$2; shift 2 ;;
    --data-dir) need_value "$@"; DATA_DIR=$2; shift 2 ;;
    --cron-backup) CRON_BACKUP=1; shift ;;
    --force) FORCE=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
done

if [ -e "$ENV_FILE" ] && [ "$FORCE" -eq 0 ]; then
  die ".env already exists in $ROOT. Nothing was changed. Use --force to replace it (the old file is kept beside it)."
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "install.sh: dry run. Nothing will be changed."
fi

# ---------------------------------------------------------------------------
echo
echo "[1/6] Check the inputs"

if [ -z "$DOMAIN" ]; then
  can_ask || die "no domain: pass --domain HOST (or set EGG_DOMAIN)"
  ask "Public domain for Egg (for example egg.example.com): "
  DOMAIN=$ANSWER
fi
DOMAIN=$(printf '%s' "$DOMAIN" | tr 'A-Z' 'a-z')
printf '%s' "$DOMAIN" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$' \
  || die "'$DOMAIN' is not a host name. Give the name only, for example egg.example.com (no https:// and no path)."

if [ -z "$SIGNIN" ]; then
  can_ask || die "no sign-in method: pass --signin oidc|password|hackclub|local (or set EGG_SIGNIN)"
  cat >&2 <<'EOF'
How will people sign in?
  1) password  email and password accounts
  2) oidc      your own OpenID Connect provider
  3) hackclub  Hack Club sign-in
  4) local     one owner, no account (only behind your own access control)
EOF
  ask "Choose 1-4: "
  case "$ANSWER" in
    1) SIGNIN=password ;;
    2) SIGNIN=oidc ;;
    3) SIGNIN=hackclub ;;
    4) SIGNIN=local ;;
    *) die "not a choice: $ANSWER" ;;
  esac
fi
case "$SIGNIN" in
  oidc|password|hackclub|local) ;;
  *) die "unknown --signin '$SIGNIN': use oidc, password, hackclub or local" ;;
esac

case "$DATA_DIR" in
  /*) ;;
  *) die "--data-dir must be an absolute path, got '$DATA_DIR'" ;;
esac
printf '%s' "$DATA_DIR" | grep -Eq '^/[A-Za-z0-9._/-]+$' \
  || die "the data folder path may only use letters, digits, . _ / and - (got '$DATA_DIR')"

# Sign-in settings, checked before anything else is touched.
case "$SIGNIN" in
  oidc)
    require_env AUTH_OIDC_ISSUER AUTH_OIDC_CLIENT_ID AUTH_OIDC_CLIENT_SECRET
    case "$AUTH_OIDC_ISSUER" in
      https://*) ;;
      *) die "AUTH_OIDC_ISSUER must start with https:// (got '$AUTH_OIDC_ISSUER')" ;;
    esac
    is_value AUTH_OIDC_ISSUER "$AUTH_OIDC_ISSUER" '^https://[A-Za-z0-9._~:/@+=,-]+$'
    is_value AUTH_OIDC_CLIENT_ID "$AUTH_OIDC_CLIENT_ID" '^[A-Za-z0-9._~:@+=,-]+$'
    is_value AUTH_OIDC_CLIENT_SECRET "$AUTH_OIDC_CLIENT_SECRET" '^[A-Za-z0-9._~:@+=,-]+$'
    if [ -n "${AUTH_OIDC_NAME:-}" ]; then
      is_value AUTH_OIDC_NAME "$AUTH_OIDC_NAME" '^[A-Za-z0-9 ._-]{1,40}$'
    fi
    if [ -n "${AUTH_OIDC_ALLOWED_DOMAINS:-}" ]; then
      is_value AUTH_OIDC_ALLOWED_DOMAINS "$AUTH_OIDC_ALLOWED_DOMAINS" '^[A-Za-z0-9.,_-]+$'
    fi
    ;;
  hackclub)
    require_env HACKCLUB_CLIENT_ID HACKCLUB_CLIENT_SECRET
    is_value HACKCLUB_CLIENT_ID "$HACKCLUB_CLIENT_ID" '^[A-Za-z0-9._~:@+=,-]+$'
    is_value HACKCLUB_CLIENT_SECRET "$HACKCLUB_CLIENT_SECRET" '^[A-Za-z0-9._~:@+=,-]+$'
    ;;
  local)
    if [ "$ASSUME_YES" -eq 0 ]; then
      can_ask || die "--signin local needs --yes: it signs anyone who reaches the site in as the owner"
      cat >&2 <<'EOF'
Local mode signs anyone who can reach this site in as its one owner.
Only use it if the site is behind your own access control (VPN, IP allow list, SSO proxy).
EOF
      ask "Type yes to continue: "
      [ "$ANSWER" = yes ] || die "stopped: local mode was not confirmed"
    fi
    ;;
esac

echo "  domain       $DOMAIN  (APP_URL=https://$DOMAIN, APP_HOST=$DOMAIN)"
echo "  sign-in      $SIGNIN"
echo "  data folder  $DATA_DIR"
echo "  .env         $ENV_FILE (mode 600)"
if [ -e "$ENV_FILE" ]; then
  echo "               exists: --force keeps the old file beside the new one"
fi

# ---------------------------------------------------------------------------
echo
echo "[2/6] Check Docker"

if ! command -v docker >/dev/null 2>&1; then
  missing "Docker is not installed. Install Docker Engine: https://docs.docker.com/engine/install/ (on Debian or Ubuntu, use the apt repository steps there), then run this again."
else
  if ! docker compose version >/dev/null 2>&1; then
    missing "the Docker Compose plugin is not installed. Install it: sudo apt-get install docker-compose-plugin (or see https://docs.docker.com/compose/install/linux/)."
  fi
  if ! _info_err=$(docker info 2>&1 >/dev/null); then
    case "$_info_err" in
      *ermission*denied*)
        missing "user $(id -un) cannot reach the Docker daemon (permission denied). Either run this script as root, or add the user to the docker group: sudo usermod -aG docker $(id -un), then log out and back in (or run: newgrp docker), and run this again."
        ;;
      *)
        missing "the Docker daemon is not running or not reachable. Start it: sudo systemctl enable --now docker"
        ;;
    esac
  else
    echo "  docker and docker compose work, and the daemon is reachable"
  fi
fi

if [ -d "$DATA_DIR" ]; then
  echo "  data folder $DATA_DIR exists"
elif [ "$(id -u)" -eq 0 ]; then
  echo "  data folder $DATA_DIR does not exist: it will be created and given to uid 1000 (the container user)"
else
  missing "the data folder $DATA_DIR does not exist. Create it, then run this again: sudo mkdir -p $DATA_DIR && sudo chown -R 1000:1000 $DATA_DIR"
fi

if [ "$PROBLEMS" -gt 0 ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "  (a real run stops here with $PROBLEMS problem(s) above)"
  else
    die "$PROBLEMS problem(s) above. Fix them and run this again. Nothing was changed."
  fi
fi

# ---------------------------------------------------------------------------
echo
echo "[3/6] Settings (.env)"

# A replaced .env keeps its APP_SECRET: a new one would make the saved SSH keys and variables unreadable.
OLD_SECRET=
if [ -e "$ENV_FILE" ]; then
  OLD_SECRET=$(sed -n 's/^APP_SECRET=//p' "$ENV_FILE" | tail -n 1 | tr -d '\r')
fi
if [ "$(printf '%s' "$OLD_SECRET" | wc -c | tr -d ' ')" -ge 32 ]; then
  SECRET=$OLD_SECRET
  echo "  APP_SECRET   kept from the existing .env (its value is not printed)"
else
  SECRET=$(new_secret)
  echo "  APP_SECRET   generated, 48 characters (its value is not printed)"
fi
OLD_SECRET=
LOCAL_SECRET=
if [ "$SIGNIN" = local ]; then
  LOCAL_SECRET=$(new_secret)
  echo "  LOCAL_MODE_SECRET generated (its value is not printed)"
fi

write_env() {
  _tmp=$ENV_FILE.tmp.$$
  {
    printf '# Written by deploy/install.sh. Keep this file private: it holds APP_SECRET.\n'
    printf 'APP_URL=https://%s\n' "$DOMAIN"
    printf 'APP_HOST=%s\n' "$DOMAIN"
    printf 'APP_SECRET=%s\n' "$SECRET"
    printf 'EGG_DATA_DIR=%s\n' "$DATA_DIR"
    printf 'DATABASE_URL=file:/data/egg.db\n'
    printf 'TRUST_PROXY=1\n'
    case "$SIGNIN" in
      password)
        printf 'PASSWORD_ACCOUNTS=1\n'
        ;;
      oidc)
        printf 'AUTH_OIDC_ISSUER=%s\n' "$AUTH_OIDC_ISSUER"
        printf 'AUTH_OIDC_CLIENT_ID=%s\n' "$AUTH_OIDC_CLIENT_ID"
        printf 'AUTH_OIDC_CLIENT_SECRET=%s\n' "$AUTH_OIDC_CLIENT_SECRET"
        if [ -n "${AUTH_OIDC_NAME:-}" ]; then printf 'AUTH_OIDC_NAME=%s\n' "$AUTH_OIDC_NAME"; fi
        if [ -n "${AUTH_OIDC_ALLOWED_DOMAINS:-}" ]; then printf 'AUTH_OIDC_ALLOWED_DOMAINS=%s\n' "$AUTH_OIDC_ALLOWED_DOMAINS"; fi
        ;;
      hackclub)
        printf 'HACKCLUB_CLIENT_ID=%s\n' "$HACKCLUB_CLIENT_ID"
        printf 'HACKCLUB_CLIENT_SECRET=%s\n' "$HACKCLUB_CLIENT_SECRET"
        ;;
      local)
        printf 'LOCAL_MODE=1\n'
        printf 'LOCAL_MODE_SECRET=%s\n' "$LOCAL_SECRET"
        printf 'LOCAL_MODE_ALLOW_REMOTE=1\n'
        ;;
    esac
  } > "$_tmp"
  chmod 600 "$_tmp"
  if [ -e "$ENV_FILE" ]; then
    mv "$ENV_FILE" "$ENV_FILE.before-install-$(date -u +%Y%m%dT%H%M%SZ)"
  fi
  mv "$_tmp" "$ENV_FILE"
}

if [ "$DRY_RUN" -eq 1 ]; then
  echo "  would write $ENV_FILE with these names (values not shown):"
  echo "    APP_URL APP_HOST APP_SECRET EGG_DATA_DIR DATABASE_URL TRUST_PROXY"
  case "$SIGNIN" in
    password) echo "    PASSWORD_ACCOUNTS" ;;
    oidc) echo "    AUTH_OIDC_ISSUER AUTH_OIDC_CLIENT_ID AUTH_OIDC_CLIENT_SECRET (and the optional ones set)" ;;
    hackclub) echo "    HACKCLUB_CLIENT_ID HACKCLUB_CLIENT_SECRET" ;;
    local) echo "    LOCAL_MODE LOCAL_MODE_SECRET LOCAL_MODE_ALLOW_REMOTE" ;;
  esac
  if [ -e "$ENV_FILE" ]; then
    echo "  would move the existing .env to $ENV_FILE.before-install-<UTC time>"
  fi
else
  write_env
  echo "  wrote $ENV_FILE (mode 600)"
fi

# ---------------------------------------------------------------------------
echo
echo "[4/6] Data folder"
if [ -d "$DATA_DIR" ]; then
  echo "  $DATA_DIR already exists"
elif [ "$(id -u)" -ne 0 ]; then
  echo "  $DATA_DIR must be created first (see step 2); this script does not use sudo"
elif [ "$DRY_RUN" -eq 1 ]; then
  echo "  would create $DATA_DIR and give it to uid 1000:1000"
else
  mkdir -p "$DATA_DIR"
  chown 1000:1000 "$DATA_DIR"
  chmod 700 "$DATA_DIR"
  echo "  created $DATA_DIR (owner 1000:1000)"
fi

# ---------------------------------------------------------------------------
echo
echo "[5/6] Start the stack"
if [ "$DRY_RUN" -eq 1 ]; then
  echo "  would run: docker compose up -d --build   (the first build takes several minutes)"
else
  if ! docker compose up -d --build; then
    die "docker compose up failed (see above). Your .env is kept. Fix the problem, then run: docker compose up -d --build"
  fi
fi

# ---------------------------------------------------------------------------
echo
echo "[6/6] Wait for the app to become healthy (up to 120 s)"

wait_healthy() {
  _waited=0
  while :; do
    _cid=$(docker compose ps -q app 2>/dev/null || true)
    _state=none
    if [ -n "$_cid" ]; then
      _state=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$_cid" 2>/dev/null || echo none)
    fi
    case "$_state" in
      healthy) return 0 ;;
      exited|dead) die "the app container stopped. Read its log: docker compose logs --tail 80 app" ;;
    esac
    if [ "$_waited" -ge 120 ]; then
      die "the app is not healthy after 120 s (state: $_state). Read its log: docker compose logs --tail 80 app"
    fi
    sleep 5
    _waited=$((_waited + 5))
  done
}

if [ "$DRY_RUN" -eq 1 ]; then
  echo "  would poll the app container's healthcheck (compose: GET /api/health on port 3000 inside the container)"
else
  wait_healthy
  echo "  the app is healthy"
fi

# ---------------------------------------------------------------------------
echo
CRON_LINE="17 3 * * * cd '$ROOT' && sh deploy/backup.sh >> '$ROOT/backups/cron.log' 2>&1"

if [ "$DRY_RUN" -eq 1 ]; then
  if [ "$CRON_BACKUP" -eq 1 ]; then
    echo
    echo "== Daily backup"
    echo "  would add this line to your crontab (or print it if crontab is missing):"
    echo "  $CRON_LINE"
  fi
  echo
  echo "Dry run finished. Nothing was changed. Run the same command without --dry-run to install."
  exit 0
fi

echo "Egg is running at https://$DOMAIN"
echo "  DNS for $DOMAIN must already point at this server, and ports 80 and 443 must be open."
echo "  Caddy gets the HTTPS certificate on the first visit, which can take a minute."
echo
echo "Back up $ENV_FILE now. It holds APP_SECRET, and without it the saved SSH keys and variables cannot be read."

if docker compose logs --no-color app 2>/dev/null | grep -qi "no administrator yet"; then
  echo
  echo "Make the first administrator. The app printed a one-time setup token in its log:"
  echo "  docker compose logs app | grep -i -A3 \"no administrator yet\""
  echo "Then sign in at https://$DOMAIN, open https://$DOMAIN/setup and enter that token."
fi

if [ "$CRON_BACKUP" -eq 1 ]; then
  echo
  echo "== Daily backup"
  case "$ROOT" in
    *"'"*) die "the repository path contains a single quote, so the cron line cannot be written safely. Add the backup line by hand." ;;
  esac
  if ! command -v crontab >/dev/null 2>&1; then
    echo "crontab is not installed here. Add this line with your scheduler:"
    echo "  $CRON_LINE"
  else
    _current=$(crontab -l 2>/dev/null || true)
    if printf '%s\n' "$_current" | grep -qF "deploy/backup.sh"; then
      echo "a backup line is already in your crontab; left unchanged"
    else
      mkdir -p "$ROOT/backups"
      chmod 700 "$ROOT/backups"
      { [ -z "$_current" ] || printf '%s\n' "$_current"; printf '%s\n' "$CRON_LINE"; } | crontab -
      echo "added to your crontab: $CRON_LINE"
    fi
  fi
fi
