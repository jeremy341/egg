// CLI group "databases": one-click Postgres and Redis databases, and image apps.
// Each export is consumed by web/scripts/egg-cli.mjs.
export const commands = [
  { name: "db list", args: [], options: ["project"], description: "List your databases, or only those linked to one project.", runner: "dbList" },
  { name: "db show", args: ["database"], description: "Show a database by name or id.", runner: "dbShow" },
  {
    name: "db create",
    args: [],
    required: ["server", "engine"],
    options: ["server", "engine", "name", "version", "project", "variable", "db-port", "backup-hour", "keep"],
    description: "Create a Postgres or Redis database on a server that can run Docker Compose.",
    runner: "dbCreate",
  },
  {
    name: "db link",
    args: ["database", "project"],
    options: ["variable"],
    description: "Give a project the database's connection variable at its next deploy.",
    runner: "dbLink",
  },
  { name: "db unlink", args: ["database"], description: "Stop giving the linked project the connection variable.", runner: "dbUnlink" },
  {
    name: "db schedule",
    args: ["database"],
    options: ["backup-hour", "keep"],
    description: "Change the daily dump hour (UTC, or off) and how many dumps are kept.",
    runner: "dbSchedule",
  },
  { name: "db start", args: ["database"], description: "Start a stopped database.", runner: "dbStart" },
  { name: "db stop", args: ["database"], description: "Stop a database. Its data stays.", runner: "dbStop" },
  { name: "db backups", args: ["database"], description: "List the dumps kept on the server.", runner: "dbBackups" },
  { name: "db backup", args: ["database"], description: "Dump a database now.", runner: "dbBackup" },
  {
    name: "db restore",
    args: ["database", "file"],
    required: ["confirm"],
    options: ["confirm"],
    description: "Replace the data with a dump, after dumping the current data. Confirm with the database name.",
    runner: "dbRestore",
  },
  {
    name: "db delete",
    args: ["database"],
    required: ["confirm"],
    options: ["confirm", "delete-data"],
    description: "Delete a database. Its data is kept on the server unless you pass --delete-data.",
    runner: "dbDelete",
  },
  {
    name: "projects create-image",
    args: [],
    required: ["name", "server", "image"],
    options: ["name", "server", "image", "container-port", "port", "pull-policy", "registry-login", "slug", "health-path", "workload-kind"],
    description: "Create an app that runs a container image from a registry, without a repository.",
    runner: "projectsCreateImage",
  },
];

export const optionTypes = {
  engine: "value",
  version: "value",
  variable: "value",
  "db-port": "value",
  "backup-hour": "value",
  keep: "value",
  "delete-data": "flag",
  image: "value",
  "container-port": "value",
  "pull-policy": "value",
  "registry-login": "value",
};

function integer(value, option, min, max, kit) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new kit.UsageError(`--${option} must be a whole number from ${min} to ${max}.`);
  return n;
}

function backupHour(value, kit) {
  return value === "off" ? null : integer(value, "backup-hour", 0, 23, kit);
}

async function projectIdOf(nest, slugOrId, kit) {
  const { projects = [] } = await nest.listProjects();
  const found = projects.find((p) => p.slug === slugOrId) ?? projects.find((p) => p.id === slugOrId);
  if (!found) throw new kit.NotFound(`No project with the slug or id "${slugOrId}".`);
  return found.id;
}

/** A database by id, or by name when only one of your databases has it. */
async function databaseOf(nest, nameOrId, kit) {
  const { databases = [] } = await nest.listDatabases();
  const byId = databases.find((d) => d.id === nameOrId);
  if (byId) return byId;
  const named = databases.filter((d) => d.name === nameOrId);
  if (named.length > 1) throw new kit.UsageError(`More than one database is named "${nameOrId}". Use its id from egg db list.`);
  if (named.length === 0) throw new kit.NotFound(`No database with the name or id "${nameOrId}".`);
  return named[0];
}

function schedule(d) {
  return d.backupHour === null ? "off" : `daily at ${String(d.backupHour).padStart(2, "0")}:00 UTC, keeps ${d.backupKeep}`;
}

function details(d, kit) {
  return [
    `Name      ${kit.clean(d.name)}`,
    `Engine    ${d.engine} ${d.version}`,
    `State     ${d.state}${d.lastError ? ` (${kit.clean(d.lastError)})` : ""}`,
    `Server    ${kit.clean(d.serverAddress)}, port ${d.hostPort} on 127.0.0.1 only`,
    `App       ${d.projectSlug ? `${kit.clean(d.projectSlug)} gets ${d.envName}` : "not linked"}`,
    `Dumps     ${schedule(d)}`,
    `Data      volume ${d.volume}, folder ${d.folder}`,
    `Shell     ${d.shellCommand}`,
    `Id        ${d.id}`,
    "",
  ].join("\n");
}

export const runners = {
  async dbList(nest, _args, flags, out, deps, _fail, kit) {
    const query = flags.project ? { projectId: await projectIdOf(nest, flags.project, kit) } : {};
    const data = await nest.listDatabases(query);
    return kit.printData(data, flags, deps, out, (visible) => visible.databases.length === 0
      ? "No databases yet. Create one with egg db create --server <id> --engine postgres.\n"
      : kit.table(["NAME", "ENGINE", "STATE", "APP", "VARIABLE", "ID"], visible.databases.map((d) => [
        kit.clean(d.name),
        `${d.engine} ${d.version}`,
        d.state,
        kit.dash(d.projectSlug),
        d.envName,
        d.id,
      ])));
  },

  async dbShow(nest, [name], flags, out, deps, _fail, kit) {
    const d = await databaseOf(nest, name, kit);
    return kit.printData({ database: d }, flags, deps, out, (visible) => details(visible.database, kit));
  },

  async dbCreate(nest, _args, flags, out, deps, _fail, kit) {
    if (!["postgres", "redis"].includes(flags.engine)) throw new kit.UsageError("--engine must be postgres or redis.");
    const input = { serverId: flags.server, engine: flags.engine };
    if (flags.name !== undefined) input.name = flags.name;
    if (flags.version !== undefined) input.version = flags.version;
    if (flags.project !== undefined) input.projectId = await projectIdOf(nest, flags.project, kit);
    if (flags.variable !== undefined) input.envName = flags.variable;
    if (flags.dbPort !== undefined) input.hostPort = integer(flags.dbPort, "db-port", 1024, 65535, kit);
    if (flags.backupHour !== undefined) input.backupHour = backupHour(flags.backupHour, kit);
    if (flags.keep !== undefined) input.backupKeep = integer(flags.keep, "keep", 1, 30, kit);
    const data = await nest.createDatabase(input);
    return kit.printData(data, flags, deps, out, (visible) => {
      const d = visible.database;
      const next = d.projectSlug ? `Deploy ${d.projectSlug} so it receives ${d.envName}.\n` : "Link it to an app with egg db link.\n";
      return `Created ${d.engine} database ${d.name} (${d.id}).\n${next}`;
    });
  },

  async dbLink(nest, [name, project], flags, out, deps, _fail, kit) {
    const d = await databaseOf(nest, name, kit);
    const changes = { projectId: await projectIdOf(nest, project, kit) };
    if (flags.variable !== undefined) changes.envName = flags.variable;
    const data = await nest.updateDatabase(d.id, changes);
    return kit.printData(data, flags, deps, out, (visible) =>
      `Linked ${visible.database.name} to ${visible.database.projectSlug}. Deploy it to receive ${visible.database.envName}.\n`);
  },

  async dbUnlink(nest, [name], flags, out, deps, _fail, kit) {
    const d = await databaseOf(nest, name, kit);
    const data = await nest.updateDatabase(d.id, { projectId: null });
    return kit.printData(data, flags, deps, out, () => `Unlinked ${d.name}. The app keeps the variable until its next deploy.\n`);
  },

  async dbSchedule(nest, [name], flags, out, deps, _fail, kit) {
    const changes = {};
    if (flags.backupHour !== undefined) changes.backupHour = backupHour(flags.backupHour, kit);
    if (flags.keep !== undefined) changes.backupKeep = integer(flags.keep, "keep", 1, 30, kit);
    if (Object.keys(changes).length === 0) throw new kit.UsageError("db schedule needs --backup-hour, --keep, or both.");
    const d = await databaseOf(nest, name, kit);
    const data = await nest.updateDatabase(d.id, changes);
    return kit.printData(data, flags, deps, out, (visible) => `Dumps for ${visible.database.name}: ${schedule(visible.database)}.\n`);
  },

  async dbStart(nest, [name], flags, out, deps, _fail, kit) {
    const d = await databaseOf(nest, name, kit);
    const data = await nest.startDatabase(d.id);
    return kit.printData(data, flags, deps, out, () => `Started ${d.name}.\n`);
  },

  async dbStop(nest, [name], flags, out, deps, _fail, kit) {
    const d = await databaseOf(nest, name, kit);
    const data = await nest.stopDatabase(d.id);
    return kit.printData(data, flags, deps, out, () => `Stopped ${d.name}. It starts again only with egg db start.\n`);
  },

  async dbBackups(nest, [name], flags, out, deps, _fail, kit) {
    const d = await databaseOf(nest, name, kit);
    const data = await nest.listDatabaseBackups(d.id);
    return kit.printData(data, flags, deps, out, (visible) => {
      const last = visible.last ? `Last dump: ${visible.last.result} at ${visible.last.at}${visible.last.message ? ` (${kit.clean(visible.last.message)})` : ""}\n` : "";
      if (visible.backups.length === 0) return `${last}No dumps yet.\n`;
      return last + kit.table(["FILE", "SIZE", "CREATED"], visible.backups.map((b) => [b.file, `${Math.ceil(b.sizeBytes / 1024)} KiB`, b.createdAt]));
    });
  },

  async dbBackup(nest, [name], flags, out, deps, _fail, kit) {
    const d = await databaseOf(nest, name, kit);
    const data = await nest.backupDatabase(d.id);
    return kit.printData(data, flags, deps, out, (visible) => `Saved ${visible.file}.\n`);
  },

  async dbRestore(nest, [name, file], flags, out, deps, _fail, kit) {
    const d = await databaseOf(nest, name, kit);
    if (flags.confirm !== d.name) throw new kit.UsageError(`Pass --confirm with the exact database name: ${d.name}`);
    const data = await nest.restoreDatabase(d.id, { file, confirmName: flags.confirm });
    return kit.printData(data, flags, deps, out, (visible) =>
      `Restored ${visible.restored}.${visible.safetyDump ? ` The data from before is in ${visible.safetyDump}.` : ""}\n`);
  },

  async dbDelete(nest, [name], flags, out, deps, _fail, kit) {
    const d = await databaseOf(nest, name, kit);
    if (flags.confirm !== d.name) throw new kit.UsageError(`Pass --confirm with the exact database name: ${d.name}`);
    const data = await nest.deleteDatabase(d.id, { confirmName: flags.confirm, ...(flags.deleteData ? { deleteData: true } : {}) });
    return kit.printData(data, flags, deps, out, (visible) => `${kit.clean(visible.message)}\n`);
  },

  async projectsCreateImage(nest, _args, flags, out, deps, _fail, kit) {
    const input = { name: flags.name, serverId: flags.server, repoUrl: "", deploymentMode: "image", imageRef: flags.image };
    if (flags.containerPort !== undefined) input.containerPort = integer(flags.containerPort, "container-port", 1, 65535, kit);
    if (flags.port !== undefined) input.port = integer(flags.port, "port", 1, 65535, kit);
    if (flags.pullPolicy !== undefined) {
      if (!["auto", "always", "cached"].includes(flags.pullPolicy)) throw new kit.UsageError("--pull-policy must be auto, always or cached.");
      input.pullPolicy = flags.pullPolicy;
    }
    if (flags.registryLogin !== undefined) input.registryCredentialId = flags.registryLogin;
    if (flags.slug !== undefined) input.slug = flags.slug;
    if (flags.healthPath !== undefined) input.healthPath = flags.healthPath;
    if (flags.workloadKind !== undefined) {
      if (!["web", "worker"].includes(flags.workloadKind)) throw new kit.UsageError("--workload-kind must be web or worker.");
      input.workloadKind = flags.workloadKind;
    }
    const data = await nest.createProject(input);
    return kit.printData(data, flags, deps, out, (visible) =>
      `Created image app ${visible.project.slug} (${visible.project.id}). Deploy it with egg deploy create ${visible.project.slug}.\n`);
  },
};
