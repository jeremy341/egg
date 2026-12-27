import { baseDir } from "@/server/deploy/layout";
import { systemdEscape } from "@/server/deploy/remote";
import type { DatabaseEngine } from "@/server/db/schema";
import { shellQuote } from "@/server/ssh/connection";

/**
 * What runs on the server for a one-click database. Each database is its own small Compose stack
 * (`eggdb-<name>-<scope>`) with one container, one named volume and no public port: it listens on
 * the Docker network that linked container apps join, and on 127.0.0.1 for apps that run directly
 * on the server. `backup.sh` and `restore.sh` sit in the database's folder, so the timer, Egg and
 * a person at the terminal all run the same two scripts.
 */

/** A database name: lowercase letters, digits and hyphens, up to 30. */
export const DATABASE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;
/** Supported major versions, newest first. The first is the default. */
export const DATABASE_VERSIONS: Record<DatabaseEngine, readonly string[]> = { postgres: ["17", "16"], redis: ["7.4"] };
export const ENGINE_PORT: Record<DatabaseEngine, number> = { postgres: 5432, redis: 6379 };
/** The names `backup.sh` writes. Nothing else in the folder is listed, restored or pruned. */
export const BACKUP_FILE = /^(?:postgres-\d{8}-\d{6}\.dump|redis-\d{8}-\d{6}\.rdb)$/;
/** A fresh database would reuse a data volume an earlier database of the same name left behind. */
export const VOLUME_EXISTS_EXIT = 41;
/** The database is not running, so nothing was dumped or restored. */
export const NOT_RUNNING_EXIT = 42;
/** Another backup or restore of the same database holds the lock. */
export const BUSY_EXIT = 43;

const DOCKER_NAME = /^[a-z0-9][a-z0-9_.-]*$/;
/** Generated passwords are base64url, so they need no escaping in a URL, an env file or a config file. */
const PASSWORD = /^[A-Za-z0-9_-]{16,128}$/;

export type DatabaseTarget = {
  id: string;
  name: string;
  engine: DatabaseEngine;
  version: string;
  hostPort: number;
  backupKeep: number;
  /** Short hash of the server id, as in every other host-global name. */
  scope: string;
  home: string;
};

/** The Compose project and container name. `eggdb-` never matches an app's `egg-<slug>` names. */
export function databaseStack(name: string, scope: string): string {
  const stack = `eggdb-${name}-${scope}`;
  if (!DATABASE_NAME.test(name) || !DOCKER_NAME.test(stack)) throw new Error("The database name is not valid.");
  return stack;
}

export const databaseVolume = (stack: string) => `${stack}_data`;
export const databaseNetwork = (stack: string) => `${stack}_default`;
/** `.databases` cannot be a project slug, so no project folder can share it. */
export const databaseDir = (home: string, name: string) => `${baseDir(home)}/.databases/${name}`;
export const databaseImage = (engine: DatabaseEngine, version: string) => `${engine}:${version}-alpine`;
const REDIS_CONF = "/usr/local/etc/redis/redis.conf";

/** The Compose file. YAML reads JSON, so the file is written as JSON and needs no YAML quoting. */
export function databaseCompose(t: DatabaseTarget): string {
  const stack = databaseStack(t.name, t.scope);
  if (!Number.isInteger(t.hostPort) || t.hostPort < 1024 || t.hostPort > 65535) throw new Error("The database port is not valid.");
  const postgres = t.engine === "postgres";
  const service = {
    image: databaseImage(t.engine, t.version),
    container_name: stack,
    restart: "unless-stopped",
    // Loopback only: reachable from the server itself, never from the internet.
    ports: [`127.0.0.1:${t.hostPort}:${ENGINE_PORT[t.engine]}`],
    security_opt: ["no-new-privileges:true"],
    logging: { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } },
    labels: { "app.egg.database": t.id },
    ...(postgres
      ? {
          // Read by the Compose CLI on the server; the file is mode 600.
          env_file: ["db.env"],
          volumes: ["data:/var/lib/postgresql/data"],
          shm_size: "128mb",
          // Over TCP: the server the image starts while it first sets up the data listens on a socket only.
          healthcheck: { test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U egg -d app"], interval: "5s", timeout: "5s", retries: 10 },
        }
      : {
          // The image's entrypoint drops to the redis user only when the command is redis-server itself.
          command: ["redis-server", REDIS_CONF],
          volumes: ["data:/data", `./redis.conf:${REDIS_CONF}:ro`],
          // Liveness only: an unauthenticated ping answers NOAUTH, which still proves the server is up.
          healthcheck: { test: ["CMD-SHELL", "redis-cli ping | grep -qE 'PONG|NOAUTH'"], interval: "5s", timeout: "5s", retries: 10 },
        }),
  };
  return `${JSON.stringify({ name: stack, services: { db: service }, volumes: { data: {} } }, null, 2)}\n`;
}

/** The secret file: Postgres's first-start variables, or Redis's config. */
export function databaseSecretFile(engine: DatabaseEngine, password: string): { file: string; mode: string; content: string } {
  if (!PASSWORD.test(password)) throw new Error("The database password has an unexpected form.");
  return engine === "postgres"
    ? { file: "db.env", mode: "600", content: `POSTGRES_USER=egg\nPOSTGRES_DB=app\nPOSTGRES_PASSWORD=${password}\n` }
    // Redis reads it as the redis user inside the container, so it is 644 inside the 700 folder.
    // RDB snapshots every minute; a crash can lose up to the last minute of writes.
    : { file: "redis.conf", mode: "644", content: `requirepass ${password}\nsave 60 1\nappendonly no\ndir /data\n` };
}

/** The connection URL an app receives. `host` is the container name on the network, or 127.0.0.1. */
export function connectionUrl(engine: DatabaseEngine, password: string, host: string, port: number): string {
  return engine === "postgres"
    ? `postgres://egg:${password}@${host}:${port}/app`
    : `redis://default:${password}@${host}:${port}/0`;
}

const HEAD = "set -euo pipefail\n";
const marker = (id: string) => `# egg-managed database=${id}`;

/** Takes the database's lock, unless the caller (restore) already holds it. */
const LOCK =
  `if [ -z "\${EGG_DB_LOCKED-}" ] && command -v flock >/dev/null 2>&1; then\n` +
  `  exec 9>"$dir/.lock"\n` +
  `  flock -n 9 || { echo "Another backup or restore of this database is running. Try again in a minute." >&2; exit ${BUSY_EXIT}; }\n` +
  `fi\n`;

const RUNNING =
  `if [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null || true)" != "true" ]; then\n` +
  `  note skipped "The database is not running." 2>/dev/null || true\n` +
  `  echo "The database is not running. Start it first." >&2; exit ${NOT_RUNNING_EXIT}\n` +
  `fi\n`;

function scriptHead(t: DatabaseTarget, purpose: string) {
  const stack = databaseStack(t.name, t.scope);
  return (
    `#!/bin/bash\n${marker(t.id)}\n# ${purpose}\n` +
    HEAD +
    `dir=${shellQuote(databaseDir(t.home, t.name))}\nc=${shellQuote(stack)}\n` +
    `cd "$dir"\nmkdir -p backups\numask 077\n` +
    `note() { printf '%s %s %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" > backups/.last.new && mv -f backups/.last.new backups/.last; }\n`
  );
}

/**
 * Dump the database into backups/, read the dump back to prove it restores, then keep the newest
 * `backupKeep`. Prints the new file's name. `--no-prune` keeps every dump (restore's safety copy).
 */
export function databaseBackupScript(t: DatabaseTarget): string {
  const keep = Math.max(1, Math.min(30, Math.trunc(t.backupKeep)));
  const dump = t.engine === "postgres"
    ? `f="backups/postgres-$(date -u +%Y%m%d-%H%M%S).dump"\n` +
      `trap 'rm -f "$f.partial"' EXIT\n` +
      `if ! docker exec "$c" pg_dump -U egg -d app --format=custom > "$f.partial"; then note failed "pg_dump failed."; echo "pg_dump failed." >&2; exit 1; fi\n` +
      `if ! docker exec -i "$c" pg_restore --list < "$f.partial" > /dev/null; then note failed "The dump could not be read back."; echo "The dump could not be read back, so it was not kept." >&2; exit 1; fi\n`
    : `f="backups/redis-$(date -u +%Y%m%d-%H%M%S).rdb"\n` +
      `trap 'rm -f "$f.partial"; docker exec "$c" rm -f /data/.egg-dump.rdb >/dev/null 2>&1 || true' EXIT\n` +
      `if ! docker exec "$c" sh -c 'REDISCLI_AUTH=$(sed -n "s/^requirepass //p" ${REDIS_CONF}) redis-cli --rdb /data/.egg-dump.rdb >/dev/null'; then note failed "redis-cli could not make a dump."; echo "redis-cli could not make a dump." >&2; exit 1; fi\n` +
      `if ! docker exec "$c" redis-check-rdb /data/.egg-dump.rdb >/dev/null; then note failed "The dump could not be read back."; echo "The dump could not be read back, so it was not kept." >&2; exit 1; fi\n` +
      `docker cp "$c:/data/.egg-dump.rdb" "$f.partial" >/dev/null\nchmod 600 "$f.partial"\n`;
  const pattern = t.engine === "postgres" ? "postgres-*.dump" : "redis-*.rdb";
  return (
    scriptHead(t, "Dumps the database into backups/ and keeps the newest dumps. Usage: backup.sh [--no-prune]") +
    LOCK +
    RUNNING +
    dump +
    `mv -f "$f.partial" "$f"\n` +
    `if [ "\${1-}" != "--no-prune" ]; then\n` +
    `  ls -1t backups/${pattern} 2>/dev/null | tail -n +${keep + 1} | while IFS= read -r old; do rm -f -- "$old"; done\n` +
    `fi\n` +
    `note ok "\${f#backups/}"\n` +
    `echo "\${f#backups/}"\n`
  );
}

/**
 * Restore one dump from backups/ into the running database. The current data is dumped first, so
 * a restore can itself be undone. Postgres restores in one transaction: it either all applies or
 * nothing changes. Redis is stopped, given the dump file, and started again.
 */
export function databaseRestoreScript(t: DatabaseTarget): string {
  const apply = t.engine === "postgres"
    ? `if ! docker exec -i "$c" pg_restore -U egg -d app --clean --if-exists --no-owner --single-transaction --exit-on-error < "backups/$file"; then\n` +
      `  echo "pg_restore failed, so nothing was changed. The data is as it was before." >&2; exit 1\n` +
      `fi\n`
    // Whatever fails from here on, Redis is not left stopped.
    : `trap 'docker start "$c" >/dev/null 2>&1 || true' EXIT\n` +
      `docker stop "$c" >/dev/null\n` +
      `docker cp "backups/$file" "$c:/data/dump.rdb" >/dev/null\n` +
      `docker start "$c" >/dev/null\n` +
      `trap - EXIT\n` +
      `s=""\nfor _ in $(seq 1 600); do s=$(docker inspect -f '{{.State.Health.Status}}' "$c" 2>/dev/null || true); [ "$s" = healthy ] && break; sleep 1; done\n` +
      `if [ "$s" != healthy ]; then echo "Redis did not become healthy after loading $file. The data from before the restore is saved as $safety." >&2; exit 1; fi\n`;
  return (
    scriptHead(t, "Restores one dump from backups/. Usage: restore.sh <file>") +
    `file="\${1-}"\n` +
    `if ! [[ "$file" =~ ^(postgres-[0-9]{8}-[0-9]{6}\\.dump|redis-[0-9]{8}-[0-9]{6}\\.rdb)$ ]] || [ ! -f "backups/$file" ]; then\n` +
    `  echo "Name a dump in backups/, such as the ones backup.sh prints." >&2; exit 2\n` +
    `fi\n` +
    LOCK +
    RUNNING +
    `safety=$(EGG_DB_LOCKED=1 bash "$dir/backup.sh" --no-prune) || { echo "The current data could not be dumped first, so nothing was restored." >&2; exit 1; }\n` +
    `echo "Saved the current data as $safety"\n` +
    apply +
    `echo "Restored $file"\n`
  );
}

function put(path: string, mode: string, content: string) {
  return `put ${shellQuote(path)} ${mode} ${shellQuote(Buffer.from(content, "utf8").toString("base64"))}\n`;
}

/**
 * Write the database's files and, with `up`, create or start its container. `fresh` is for a
 * database that has never run: a data volume it did not make is then refused.
 */
export function databaseSetupScript(
  t: DatabaseTarget,
  password: string,
  opts: { up: boolean; fresh: boolean }
): string {
  const stack = databaseStack(t.name, t.scope);
  const dir = databaseDir(t.home, t.name);
  const secret = databaseSecretFile(t.engine, password);
  return (
    HEAD +
    `command -v docker >/dev/null 2>&1 || { echo "Docker is not available on this server." >&2; exit 1; }\n` +
    `docker compose version >/dev/null 2>&1 || { echo "Docker Compose is not installed on this server." >&2; exit 1; }\n` +
    (opts.fresh
      // compose.yaml is written only after this check, so one naming this database means the volume is its own.
      ? `if docker volume inspect ${shellQuote(databaseVolume(stack))} >/dev/null 2>&1 && ! grep -qF -- ${shellQuote(t.id)} ${shellQuote(`${dir}/compose.yaml`)} 2>/dev/null; then\n` +
        `  echo ${shellQuote(`A data volume called ${databaseVolume(stack)} is already on this server, left by an earlier database with this name. Choose another name, or remove that volume yourself after checking you no longer need it.`)} >&2; exit ${VOLUME_EXISTS_EXIT}\n` +
        `fi\n`
      : "") +
    `put() { printf '%s' "$3" | base64 -d > "$1.new" && chmod "$2" "$1.new" && mv -f "$1.new" "$1"; }\n` +
    `umask 077\nmkdir -p ${shellQuote(`${dir}/backups`)}\nchmod 700 ${shellQuote(dir)}\n` +
    put(`${dir}/compose.yaml`, "600", databaseCompose(t)) +
    put(`${dir}/${secret.file}`, secret.mode, secret.content) +
    put(`${dir}/backup.sh`, "700", databaseBackupScript(t)) +
    put(`${dir}/restore.sh`, "700", databaseRestoreScript(t)) +
    (opts.up
      ? `cd ${shellQuote(dir)}\n` +
        `docker compose -p ${shellQuote(stack)} -f compose.yaml up -d --quiet-pull\n` +
        `s=""\nfor _ in $(seq 1 60); do s=$(docker inspect -f '{{.State.Health.Status}}' ${shellQuote(stack)} 2>/dev/null || true); [ "$s" = healthy ] && break; sleep 2; done\n` +
        `if [ "$s" != healthy ]; then docker logs --tail 20 ${shellQuote(stack)} >&2 2>&1 || true; echo "The database did not become ready." >&2; exit 1; fi\n` +
        `echo "The database is running."\n`
      : "")
  );
}

/** Stop the container. The volume, the network and the files stay; only Start runs it again. */
export function databaseStopScript(t: DatabaseTarget): string {
  const stack = databaseStack(t.name, t.scope);
  return (
    HEAD +
    `cd ${shellQuote(databaseDir(t.home, t.name))}\n` +
    `docker compose -p ${shellQuote(stack)} -f compose.yaml stop\n`
  );
}

export function backupUnits(t: Pick<DatabaseTarget, "name" | "scope">) {
  const base = `${databaseStack(t.name, t.scope)}-backup`;
  return { service: `${base}.service`, timer: `${base}.timer` };
}

/** Install the daily backup timer when `hour` is set, or remove it. Refuses to touch units that are not this database's. */
export function databaseScheduleScript(t: DatabaseTarget, unitDir: string, hour: number | null): string {
  const units = backupUnits(t);
  const service = `${unitDir}/${units.service}`;
  const timer = `${unitDir}/${units.timer}`;
  const own = marker(t.id);
  const guard =
    `for u in ${shellQuote(service)} ${shellQuote(timer)}; do\n` +
    `  if [ -e "$u" ] && ! grep -qxF ${shellQuote(own)} "$u"; then echo "A unit called \${u##*/} is already there and is not this database's. Nothing was changed." >&2; exit 1; fi\n` +
    `done\n`;
  if (hour === null) {
    return (
      HEAD + guard +
      `if [ -e ${shellQuote(timer)} ]; then systemctl disable --now ${shellQuote(units.timer)} >/dev/null 2>&1 || true; fi\n` +
      `rm -f ${shellQuote(service)} ${shellQuote(timer)}\nsystemctl daemon-reload >/dev/null 2>&1 || true\n`
    );
  }
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error("The backup hour is not valid.");
  const script = `${databaseDir(t.home, t.name)}/backup.sh`;
  const serviceFile =
    `${own}\n[Unit]\nDescription=Egg database backup: ${t.name}\nAfter=docker.service\n\n` +
    `[Service]\nType=oneshot\nExecStart=/bin/bash -c ${JSON.stringify(systemdEscape(`exec /bin/bash ${shellQuote(script)}`))}\n` +
    `Nice=10\nTimeoutStartSec=3600\n`;
  const timerFile =
    `${own}\n[Unit]\nDescription=Egg database backup schedule: ${t.name}\n\n` +
    // Persistent: a dump missed while the server was off runs when it is back.
    `[Timer]\nOnCalendar=*-*-* ${String(hour).padStart(2, "0")}:00:00 UTC\nPersistent=true\nRandomizedDelaySec=300\nUnit=${units.service}\n\n` +
    `[Install]\nWantedBy=timers.target\n`;
  return (
    HEAD + guard +
    `put() { printf '%s' "$3" | base64 -d > "$1.new" && chmod "$2" "$1.new" && mv -f "$1.new" "$1"; }\n` +
    put(service, "644", serviceFile) +
    put(timer, "644", timerFile) +
    `systemctl daemon-reload\nsystemctl enable --now ${shellQuote(units.timer)} >/dev/null\n`
  );
}

/** What is in backups/: the last result, each dump, and whether the container runs. */
export function databaseBackupsScript(t: DatabaseTarget): string {
  const stack = databaseStack(t.name, t.scope);
  return (
    `set +e\n` +
    `echo "state $(docker inspect -f '{{.State.Status}}' ${shellQuote(stack)} 2>/dev/null || echo missing)"\n` +
    `cd ${shellQuote(`${databaseDir(t.home, t.name)}/backups`)} 2>/dev/null || exit 0\n` +
    `[ -f .last ] && echo "last $(head -c 400 .last)"\n` +
    `for f in postgres-*.dump redis-*.rdb; do [ -f "$f" ] && echo "file $f $(stat -c '%s %Y' "$f")"; done\n` +
    `exit 0\n`
  );
}

export type BackupListing = {
  /** The container's Docker state, or "missing". */
  containerState: string;
  last: { at: string; result: "ok" | "failed" | "skipped"; message: string } | null;
  backups: { file: string; sizeBytes: number; createdAt: string }[];
};

export function parseBackupListing(stdout: string): BackupListing {
  const listing: BackupListing = { containerState: "missing", last: null, backups: [] };
  for (const line of stdout.split(/\r?\n/)) {
    const state = /^state (\S+)$/.exec(line);
    if (state) listing.containerState = state[1];
    const last = /^last (\S+) (ok|failed|skipped) ?(.*)$/.exec(line);
    if (last) listing.last = { at: last[1], result: last[2] as "ok" | "failed" | "skipped", message: last[3].slice(0, 300) };
    const file = /^file (\S+) (\d+) (\d+)$/.exec(line);
    if (file && BACKUP_FILE.test(file[1])) {
      listing.backups.push({ file: file[1], sizeBytes: Number(file[2]), createdAt: new Date(Number(file[3]) * 1000).toISOString() });
    }
  }
  listing.backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.file.localeCompare(a.file));
  return listing;
}

/** What the remove script prints when the data on the server is not this database's to delete. */
export const KEPT_EARLIER_DATA = "This database never started";

/**
 * Remove the container, its network and the backup timer. The volume and the folder (with its
 * dumps) stay unless `deleteData`, which the caller only passes after an explicit confirmation.
 * With `neverRan` (its first setup did not finish) they may be an earlier database's with the same
 * name, so they only go when the folder names this database, as in `databaseSetupScript`.
 */
export function databaseRemoveScript(t: DatabaseTarget, unitDir: string, deleteData: boolean, neverRan = false): string {
  const stack = databaseStack(t.name, t.scope);
  const dir = databaseDir(t.home, t.name);
  const network = databaseNetwork(stack);
  return (
    // A daemon that does not answer looks like "no container, no volume", so nothing is removed until it does.
    `docker version >/dev/null 2>&1 || { echo "Docker did not answer, so nothing was removed. Try again when Docker is running." >&2; exit 1; }\n` +
    databaseScheduleScript(t, unitDir, null) +
    `set +e\n` +
    // Linked apps joined the network; Docker refuses to remove a network that still has members.
    `for m in $(docker network inspect -f '{{range $k, $v := .Containers}}{{$k}} {{end}}' ${shellQuote(network)} 2>/dev/null); do docker network disconnect -f ${shellQuote(network)} "$m" >/dev/null 2>&1; done\n` +
    `docker rm -f ${shellQuote(stack)} >/dev/null 2>&1\n` +
    // Listed rather than inspected: a list that fails is not the same answer as "gone".
    `left=$(docker ps -aq --filter ${shellQuote(`name=^/?${stack}$`)}) && [ -z "$left" ] || { echo "The database container could not be removed." >&2; exit 1; }\n` +
    `docker network rm ${shellQuote(network)} >/dev/null 2>&1\n` +
    (deleteData && neverRan
      ? `if { docker volume inspect ${shellQuote(databaseVolume(stack))} >/dev/null 2>&1 || [ -e ${shellQuote(dir)} ]; } && ! grep -qF -- ${shellQuote(t.id)} ${shellQuote(`${dir}/compose.yaml`)} 2>/dev/null; then\n` +
        `  echo ${shellQuote(`${KEPT_EARLIER_DATA}, so the data volume ${databaseVolume(stack)} and the folder ${dir} were kept: they may belong to an earlier database with this name. Remove them yourself after checking you no longer need them.`)}; exit 0\n` +
        `fi\n`
      : "") +
    (deleteData
      ? `docker volume rm ${shellQuote(databaseVolume(stack))} >/dev/null 2>&1\n` +
        `left=$(docker volume ls -q) && ! printf '%s\\n' "$left" | grep -qxF ${shellQuote(databaseVolume(stack))} || { echo "The data volume could not be removed." >&2; exit 1; }\n` +
        `rm -rf -- ${shellQuote(dir)}\n`
      : `echo ${shellQuote(`Kept the data volume ${databaseVolume(stack)} and the folder ${dir} with its dumps.`)}\n`) +
    `exit 0\n`
  );
}
