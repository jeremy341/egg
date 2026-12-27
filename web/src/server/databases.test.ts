import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { upsertUser } from "@/server/auth/session";
import type { Principal } from "@/server/api-tokens";
import { DATABASE_ENDPOINTS } from "@/server/api-v1-databases";
import { newId } from "@/server/crypto";
import { schema } from "@/server/db";
import {
  backupDatabase,
  copyDatabaseOffsite,
  createDatabase,
  deleteDatabase,
  getDatabase,
  linkedDatabaseEnv,
  listDatabaseBackups,
  listOffsiteCopies,
  restoreDatabase,
  purgeDeletedDatabaseCopies,
  runScheduledDatabaseOffsiteCopies,
  startDatabase,
  stopDatabase,
  updateDatabase,
  type DatabaseDeps,
  type OffsiteDeps,
} from "@/server/databases";
import { KEPT_EARLIER_DATA, databaseDir, databaseSetupScript } from "@/server/deploy/database-scripts";
import { HttpError } from "@/server/http";
import { S3Error } from "../../scripts/s3-lib.mjs";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let serverId: string;
let otherServerId: string;

type Reply = { code: number; stdout?: string; stderr?: string };

/** A fake SSH session: records every script and answers with `reply`. */
function fake(reply: (script: string) => Reply = () => ({ code: 0 }), compose = true) {
  const scripts: string[] = [];
  const session = {
    exec: async () => ({ code: 0, stdout: "/home/nest", stderr: "" }),
    script: async (script: string) => {
      scripts.push(script);
      const r = reply(script);
      return { code: r.code, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
  };
  const deps: DatabaseDeps = {
    withSession: async (_server, fn) => fn(session as never),
    composeReady: async () => ({ ok: compose, reason: compose ? null : "the Docker Compose CLI is not installed" }),
  };
  return { deps, scripts };
}

/** The password the setup script wrote into the secret file. */
function passwordFrom(scripts: string[]) {
  for (const s of scripts) {
    for (const m of s.matchAll(/put '[^']*\/(?:db\.env|redis\.conf)' \d+ '([^']+)'/g)) {
      const text = Buffer.from(m[1], "base64").toString("utf8");
      const pw = /POSTGRES_PASSWORD=(\S+)/.exec(text)?.[1] ?? /requirepass (\S+)/.exec(text)?.[1];
      if (pw) return pw;
    }
  }
  throw new Error("no password in the scripts");
}

async function status(promise: Promise<unknown>) {
  return promise.then(() => 200, (e: unknown) => (e instanceof HttpError ? e.status : e instanceof Error && e.name === "ZodError" ? 400 : 500));
}

let nextPort = 9100;
function imageApp(name: string, server = serverId) {
  return createProject(userId, { serverId: server, name, deploymentMode: "image", imageRef: "nginx:1.27", repoUrl: "", port: nextPort++ });
}

/** A source app inserted directly, so no repository check runs. */
async function nativeApp(slug: string, port: number) {
  const [row] = await ctx.db.insert(schema.projects).values({
    id: newId(), userId, serverId, slug, name: slug, repoUrl: `https://github.com/acme/${slug}.git`, runtime: "node", port, listenPort: port,
    createdAt: new Date(), updatedAt: new Date(),
  }).returning();
  return row;
}

beforeAll(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "db-owner", name: "Owner", email: null, slackId: null })).id;
  serverId = (await createServer(userId, "db-server")).id;
  otherServerId = (await createServer(userId, "db-server-2")).id;
});

afterAll(async () => {
  await ctx.cleanup();
});

describe("creating a database", () => {
  it("refuses a server whose Docker Compose check fails, and keeps no record", async () => {
    const { deps, scripts } = fake(undefined, false);
    const err = await createDatabase(userId, { serverId, engine: "postgres", name: "nocompose" }, deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(400);
    expect((err as HttpError).message).toContain("Docker Compose CLI is not installed");
    expect(scripts).toHaveLength(0);
    expect(await ctx.db.select().from(schema.databases).where(eq(schema.databases.name, "nocompose"))).toHaveLength(0);
  });

  it("creates a running Postgres linked to an app, named after it, and never shows the password", async () => {
    const app = await imageApp("Shop");
    const { deps, scripts } = fake();
    const view = await createDatabase(userId, { serverId, engine: "postgres", projectId: app.id }, deps);
    expect(view).toMatchObject({ name: "shop-db", engine: "postgres", version: "17", state: "running", envName: "DATABASE_URL", projectSlug: "shop", backupHour: 3, backupKeep: 7 });
    expect(view.hostPort).toBeGreaterThanOrEqual(15432);
    // A fresh setup, then the daily timer.
    expect(scripts[0]).toContain("docker volume inspect");
    expect(scripts[1]).toContain("systemctl enable --now");
    const password = passwordFrom(scripts);
    expect(password).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(JSON.stringify(view)).not.toContain(password);
    expect(JSON.stringify(await getDatabase(userId, view.id))).not.toContain(password);
  });

  it("picks a port no app or database on the server uses", async () => {
    await nativeApp("taken-port", 16379);
    const { deps } = fake();
    const view = await createDatabase(userId, { serverId, engine: "redis", name: "cache" }, deps);
    expect(view.hostPort).toBe(16380);
    expect(view.envName).toBe("REDIS_URL");
    expect(await status(createDatabase(userId, { serverId, engine: "redis", name: "cache-two", hostPort: 16380 }, fake().deps))).toBe(409);
  });

  it("refuses a data volume left by an earlier database of the same name, and keeps no record", async () => {
    const { deps } = fake(() => ({ code: 41, stderr: "A data volume called eggdb-old-x_data is already on this server." }));
    expect(await status(createDatabase(userId, { serverId, engine: "postgres", name: "old" }, deps))).toBe(409);
    expect(await ctx.db.select().from(schema.databases).where(eq(schema.databases.name, "old"))).toHaveLength(0);
  });

  it("records a failed start so it can be retried", async () => {
    const { deps } = fake(() => ({ code: 1, stderr: "pull access denied" }));
    expect(await status(createDatabase(userId, { serverId, engine: "postgres", name: "broken" }, deps))).toBe(502);
    const [row] = await ctx.db.select().from(schema.databases).where(eq(schema.databases.name, "broken"));
    expect(row.state).toBe("failed");
    expect(row.lastError).toContain("pull access denied");
  });

  it("does not let a Start run while the first setup is still going", async () => {
    let early: Promise<number | undefined> | undefined;
    const starter = fake();
    const { deps } = fake(() => ({ code: 0 }));
    const inner = deps.withSession;
    deps.withSession = async (server, fn) => {
      const [row] = await ctx.db.select().from(schema.databases).where(eq(schema.databases.name, "in-flight"));
      early = status(startDatabase(userId, row.id, starter.deps));
      expect(await early).toBe(409);
      expect(await status(deleteDatabase(userId, row.id, { confirmName: "in-flight" }, starter.deps))).toBe(409);
      return inner(server, fn);
    };
    await createDatabase(userId, { serverId, engine: "postgres", name: "in-flight" }, deps);
    expect(early).toBeDefined();
    expect(starter.scripts).toHaveLength(0);
  });

  it("links only to an app on the same server, and never gives one app the same variable twice", async () => {
    const elsewhere = await imageApp("Elsewhere", otherServerId);
    expect(await status(createDatabase(userId, { serverId, engine: "postgres", name: "cross", projectId: elsewhere.id }, fake().deps))).toBe(400);
    const app = await imageApp("Twice");
    await createDatabase(userId, { serverId, engine: "postgres", projectId: app.id }, fake().deps);
    expect(await status(createDatabase(userId, { serverId, engine: "postgres", name: "twice-2", projectId: app.id }, fake().deps))).toBe(409);
    const second = await createDatabase(userId, { serverId, engine: "postgres", name: "twice-3", projectId: app.id, envName: "ANALYTICS_URL" }, fake().deps);
    expect(second.envName).toBe("ANALYTICS_URL");
  });

  it("refuses variable names Egg sets itself", async () => {
    expect(await status(createDatabase(userId, { serverId, engine: "redis", name: "reserved", envName: "PORT" }, fake().deps))).toBe(400);
  });
});

describe("the connection variable", () => {
  it("gives a container app the container name and network, and a native app 127.0.0.1", async () => {
    const container = await imageApp("Container App");
    const native = await nativeApp("native-app", 9500);
    const a = fake();
    const pgView = await createDatabase(userId, { serverId, engine: "postgres", projectId: container.id }, a.deps);
    const b = fake();
    const redisView = await createDatabase(userId, { serverId, engine: "redis", projectId: native.id }, b.deps);

    const forContainer = await linkedDatabaseEnv(container);
    expect(forContainer.env.DATABASE_URL).toBe(`postgres://egg:${passwordFrom(a.scripts)}@${pgView.container}:5432/app`);
    expect(forContainer.networks).toEqual([`${pgView.container}_default`]);

    const forNative = await linkedDatabaseEnv(native);
    expect(forNative.env.REDIS_URL).toBe(`redis://default:${passwordFrom(b.scripts)}@127.0.0.1:${redisView.hostPort}/0`);
    expect(forNative.networks).toEqual([]);
  });

  it("leaves out a database that never started, with a note for the deploy log", async () => {
    const app = await imageApp("Never Started");
    await createDatabase(userId, { serverId, engine: "postgres", projectId: app.id }, fake(() => ({ code: 1 })).deps).catch(() => {});
    const linked = await linkedDatabaseEnv(app);
    expect(linked.env).toEqual({});
    expect(linked.notes.join(" ")).toContain("has not started yet");
  });

  it("keeps the variable for a stopped database, and after a failed Start", async () => {
    const app = await imageApp("Paused");
    const view = await createDatabase(userId, { serverId, engine: "postgres", projectId: app.id }, fake().deps);
    await stopDatabase(userId, view.id, fake().deps);
    expect(await status(startDatabase(userId, view.id, fake(() => ({ code: 1, stderr: "no space left" })).deps))).toBe(502);
    const row = await getDatabase(userId, view.id);
    expect(row.state).toBe("stopped");
    expect(row.lastError).toContain("no space left");
    expect(Object.keys((await linkedDatabaseEnv(app)).env)).toEqual(["DATABASE_URL"]);
    const started = await startDatabase(userId, view.id, fake().deps);
    expect(started).toMatchObject({ state: "running", stoppedAt: null, lastError: null });
  });

  it("sets the backup timer when a database that failed its first setup is started", async () => {
    await createDatabase(userId, { serverId, engine: "postgres", name: "late-start" }, fake(() => ({ code: 1 })).deps).catch(() => {});
    const [row] = await ctx.db.select().from(schema.databases).where(eq(schema.databases.name, "late-start"));
    const { deps, scripts } = fake();
    expect(await startDatabase(userId, row.id, deps)).toMatchObject({ state: "running", backupHour: 3 });
    expect(scripts.some((s) => s.includes("systemctl enable --now"))).toBe(true);
  });

  it("says the database runs when only its backup timer could not be set", async () => {
    await createDatabase(userId, { serverId, engine: "postgres", name: "no-timer" }, fake(() => ({ code: 1 })).deps).catch(() => {});
    const [row] = await ctx.db.select().from(schema.databases).where(eq(schema.databases.name, "no-timer"));
    const { deps } = fake((s) => (s.includes("systemctl enable --now") ? { code: 1, stderr: "timer refused" } : { code: 0 }));
    expect(await status(startDatabase(userId, row.id, deps))).toBe(502);
    expect(await getDatabase(userId, row.id)).toMatchObject({ state: "running", lastError: expect.stringContaining("timer refused") });
  });

  it("moves to another app when relinked, and stops when unlinked", async () => {
    const first = await imageApp("First");
    const second = await imageApp("Second");
    const view = await createDatabase(userId, { serverId, engine: "redis", name: "moving", projectId: first.id }, fake().deps);
    const { deps, scripts } = fake();
    await updateDatabase(userId, view.id, { projectId: second.id }, deps);
    // Linking never touches the server.
    expect(scripts).toHaveLength(0);
    expect(Object.keys((await linkedDatabaseEnv(first)).env)).toEqual([]);
    expect(Object.keys((await linkedDatabaseEnv(second)).env)).toEqual(["REDIS_URL"]);
    await updateDatabase(userId, view.id, { projectId: null }, deps);
    expect(Object.keys((await linkedDatabaseEnv(second)).env)).toEqual([]);
  });

  it("rewrites the scripts and the timer when the schedule changes", async () => {
    const view = await createDatabase(userId, { serverId, engine: "postgres", name: "sched" }, fake().deps);
    const { deps, scripts } = fake();
    const updated = await updateDatabase(userId, view.id, { backupHour: null, backupKeep: 3 }, deps);
    expect(updated).toMatchObject({ backupHour: null, backupKeep: 3 });
    expect(scripts[0]).not.toContain("compose -p");
    expect(scripts[1]).toContain("rm -f");
  });
});

describe("dumps", () => {
  const listing = [
    "state running",
    "last 2026-12-25T03:00:00Z failed pg_dump: no space left",
    "file postgres-20261224-030000.dump 2048 1798081200",
    "file postgres-20261225-030000.dump 4096 1798167600",
    "file notes.txt 1 1798167600",
  ].join("\n");

  it("lists the dumps on the server newest first, with the last run's result", async () => {
    const view = await createDatabase(userId, { serverId, engine: "postgres", name: "listed" }, fake().deps);
    const { deps, scripts } = fake(() => ({ code: 0, stdout: listing }));
    expect(await listDatabaseBackups(userId, view.id, deps)).toEqual({
      containerState: "running",
      last: { at: "2026-12-25T03:00:00Z", result: "failed", message: "pg_dump: no space left" },
      backups: [
        { file: "postgres-20261225-030000.dump", sizeBytes: 4096, createdAt: new Date(1798167600_000).toISOString() },
        { file: "postgres-20261224-030000.dump", sizeBytes: 2048, createdAt: new Date(1798081200_000).toISOString() },
      ],
    });
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("/listed/backups'");
    expect(await status(listDatabaseBackups(userId, view.id, fake(() => ({ code: 1, stderr: "gone" })).deps))).toBe(502);
  });

  it("dumps now with the timer's script and reports the file it wrote", async () => {
    const view = await createDatabase(userId, { serverId, engine: "postgres", name: "dumped" }, fake().deps);
    const { deps, scripts } = fake(() => ({ code: 0, stdout: "Dumping\npostgres-20261226-120000.dump\n" }));
    expect(await backupDatabase(userId, view.id, deps)).toEqual({ file: "postgres-20261226-120000.dump", offsite: null });
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("/dumped/backup.sh'");

    expect(await status(backupDatabase(userId, view.id, fake(() => ({ code: 0, stdout: "nothing to report\n" })).deps))).toBe(502);
    expect(await status(backupDatabase(userId, view.id, fake(() => ({ code: 1, stderr: "no space left" })).deps))).toBe(502);
    const logged = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "database.backup"));
    expect(logged.map((entry) => JSON.parse(entry.meta!))).toEqual([{ name: "dumped", file: "postgres-20261226-120000.dump" }]);
  });

  it("does not run anything for another account", async () => {
    const view = await createDatabase(userId, { serverId, engine: "redis", name: "private-dumps" }, fake().deps);
    const stranger = (await upsertUser({ id: "db-stranger", name: "Stranger", email: null, slackId: null })).id;
    const { deps, scripts } = fake();
    expect(await status(listDatabaseBackups(stranger, view.id, deps))).toBe(404);
    expect(await status(backupDatabase(stranger, view.id, deps))).toBe(404);
    expect(scripts).toEqual([]);
  });
});

describe("restore and delete", () => {
  it("restores only with the exact name, a dump of this engine, and a running database", async () => {
    const view = await createDatabase(userId, { serverId, engine: "postgres", name: "restorable" }, fake().deps);
    const file = "postgres-20261224-030000.dump";
    expect(await status(restoreDatabase(userId, view.id, { file, confirmName: "Restorable" }, fake().deps))).toBe(400);
    expect(await status(restoreDatabase(userId, view.id, { file: "redis-20261224-030000.rdb", confirmName: "restorable" }, fake().deps))).toBe(400);
    expect(await status(restoreDatabase(userId, view.id, { file: "../x.dump", confirmName: "restorable" }, fake().deps))).toBe(400);

    const { deps, scripts } = fake(() => ({ code: 0, stdout: "Saved the current data as postgres-20261225-101500.dump\nRestored x\n" }));
    expect(await restoreDatabase(userId, view.id, { file, confirmName: "restorable" }, deps)).toEqual({ restored: file, safetyDump: "postgres-20261225-101500.dump", source: "server" });
    expect(scripts[0]).toContain(`/restore.sh' '${file}'`);

    await stopDatabase(userId, view.id, fake().deps);
    expect(await status(restoreDatabase(userId, view.id, { file, confirmName: "restorable" }, fake().deps))).toBe(409);
  });

  it("keeps the data volume unless deleting data is asked for, and needs the exact name either way", async () => {
    const keep = await createDatabase(userId, { serverId, engine: "postgres", name: "keep-me" }, fake().deps);
    expect(await status(deleteDatabase(userId, keep.id, { confirmName: "keep" }, fake().deps))).toBe(400);
    const a = fake(() => ({ code: 0, stdout: "Kept the data volume x\n" }));
    const kept = await deleteDatabase(userId, keep.id, { confirmName: "keep-me" }, a.deps);
    expect(kept).toMatchObject({ deleted: true, dataDeleted: false, keptVolume: `${keep.container}_data` });
    expect(a.scripts[0]).not.toContain("docker volume rm");
    expect(await status(getDatabase(userId, keep.id))).toBe(404);

    const wipe = await createDatabase(userId, { serverId, engine: "redis", name: "wipe-me" }, fake().deps);
    const b = fake();
    expect(await deleteDatabase(userId, wipe.id, { confirmName: "wipe-me", deleteData: true }, b.deps)).toMatchObject({ dataDeleted: true, keptVolume: null });
    expect(b.scripts[0]).toContain("docker volume rm");
  });

  it("keeps a database when its app is deleted, unlinked", async () => {
    const app = await imageApp("Short Lived");
    const view = await createDatabase(userId, { serverId, engine: "postgres", projectId: app.id }, fake().deps);
    await ctx.db.delete(schema.projects).where(eq(schema.projects.id, app.id));
    expect(await getDatabase(userId, view.id)).toMatchObject({ projectId: null, state: "running" });
  });
});

describe("a database on a disconnected server", () => {
  it("can be forgotten without the server, but its data cannot be deleted from here", async () => {
    const made = await createDatabase(userId, { serverId, name: "orphan", engine: "postgres" }, fake().deps);
    await ctx.db.update(schema.servers).set({ status: "disconnected" }).where(eq(schema.servers.id, serverId));
    const unreachable = { ...fake().deps, withSession: async () => { throw new Error("no server"); } };
    try {
      await expect(deleteDatabase(userId, made.id, { confirmName: "orphan", deleteData: true }, unreachable)).rejects.toMatchObject({ status: 409 });
      await expect(deleteDatabase(userId, made.id, { confirmName: "orphan" }, unreachable)).resolves.toMatchObject({ deleted: true, dataDeleted: false });
      await expect(getDatabase(userId, made.id)).rejects.toMatchObject({ status: 404 });
    } finally {
      await ctx.db.update(schema.servers).set({ status: "connected" }).where(eq(schema.servers.id, serverId));
    }
  });
});

describe("ports shared with apps", () => {
  it("refuses an app on a port a database holds", async () => {
    const view = await createDatabase(userId, { serverId, engine: "postgres", name: "port-holder" }, fake().deps);
    const err = await createProject(userId, { serverId, name: "Port Clash", deploymentMode: "image", imageRef: "nginx:1.27", repoUrl: "", port: view.hostPort }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).message).toContain("port-holder");
  });
});

describe("project-scoped tokens", () => {
  it("only see the databases of their own projects", async () => {
    const mine = await imageApp("Scoped Mine");
    const view = await createDatabase(userId, { serverId, engine: "redis", name: "scoped-db", projectId: mine.id }, fake().deps);
    const other = await createDatabase(userId, { serverId, engine: "redis", name: "unscoped-db" }, fake().deps);
    const scoped: Principal = { userId, tokenId: "t", scopes: ["projects:read"], projectIds: [mine.id] };
    const ep = (id: string) => DATABASE_ENDPOINTS.find((e) => e.id === id)!;
    const listed = (await ep("list_databases").run(scoped, {} as never)) as { databases: { id: string }[] };
    expect(listed.databases.map((d) => d.id)).toEqual([view.id]);
    expect(await status(Promise.resolve().then(() => ep("get_database").run(scoped, { databaseId: other.id } as never)))).toBe(404);
    expect(await ep("get_database").run(scoped, { databaseId: view.id } as never)).toMatchObject({ database: { name: "scoped-db" } });
  });
});

describe("off-server copies", () => {
  const storage = { endpoint: new URL("https://s3.example.test"), bucket: "eggs", region: "us-east-1", accessKeyId: "AKIAEXAMPLE", secretAccessKey: "not-a-real-key", prefix: "egg/" };
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });

  /** An S3 stand-in: objects by full key. `flags.failUploads` makes every upload refused. */
  function bucket() {
    const objects = new Map<string, Buffer>();
    const flags = { failUploads: false, failRemoves: false };
    const offsite: Partial<OffsiteDeps> = {
      storage: () => storage,
      upload: async (config, name, file) => {
        if (flags.failUploads) throw new S3Error("S3 answered HTTP 503 (SlowDown)", 503, "SlowDown");
        objects.set(config.prefix + name, await readFile(file));
        return { key: config.prefix + name };
      },
      download: async (config, name, destination) => {
        const bytes = objects.get(config.prefix + name);
        if (!bytes) throw new S3Error("S3 answered HTTP 404 (NoSuchKey)", 404, "NoSuchKey");
        await writeFile(destination, bytes);
      },
      list: async (config) => [...objects.entries()]
        .filter(([key]) => key.startsWith(config.prefix))
        .map(([key, bytes]) => ({ key, size: bytes.length, modified: "2026-12-26T03:00:00.000Z" })),
      remove: async (config, name) => {
        if (flags.failRemoves) throw new S3Error("S3 answered HTTP 403 (AccessDenied)", 403, "AccessDenied");
        objects.delete(config.prefix + name);
      },
    };
    return { objects, flags, offsite };
  }

  /**
   * A server that answers like Egg's scripts: backup.sh prints `newFile`, the listing shows `dumps`,
   * `cat` streams a dump into the sink, and a staged upload is kept. Every step is recorded in order.
   */
  function server(dumps: Record<string, Buffer>, newFile = "postgres-20261226-120000.dump", listed: Record<string, number> = {}) {
    const events: string[] = [];
    const commands: string[] = [];
    const scripts: string[] = [];
    const staged = new Map<string, Buffer>();
    const listing = Object.entries(dumps).map(([file, bytes]) => `file ${file} ${listed[file] ?? bytes.length} 1798167600`).join("\n");
    const session = {
      exec: async (command: string, opts: { stdoutSink?: Writable; stdinStream?: Readable } = {}) => {
        const cat = /^cat '.*\/backups\/([^']+)'$/.exec(command);
        if (cat) {
          events.push(`cat ${cat[1]}`);
          const bytes = dumps[cat[1]];
          if (!bytes) return { code: 1, stdout: "", stderr: "no such file" };
          opts.stdoutSink!.write(bytes);
          return ok();
        }
        const stage = /cat > '\.offsite-([^']+)\.partial'/.exec(command);
        if (stage) {
          const chunks: Buffer[] = [];
          for await (const chunk of opts.stdinStream!) chunks.push(Buffer.from(chunk));
          staged.set(stage[1], Buffer.concat(chunks));
          events.push(`stage ${stage[1]}`);
          commands.push(command);
          return ok();
        }
        return ok("/home/nest");
      },
      script: async (script: string) => {
        scripts.push(script);
        if (script.startsWith("exec /bin/bash") && script.includes("backup.sh")) return ok(`${newFile}\n`);
        if (script.startsWith("exec /bin/bash") && script.includes("restore.sh")) {
          events.push("restore");
          return ok("Saved the current data as postgres-20261226-101500.dump\n");
        }
        if (script.includes("for f in postgres-*.dump")) return ok(listing);
        return ok();
      },
    };
    return { session, events, commands, scripts, staged };
  }

  const depsWith = (session: unknown, offsite: Partial<OffsiteDeps>): DatabaseDeps => ({
    withSession: async (_server, fn) => fn(session as never),
    composeReady: async () => ({ ok: true, reason: null }),
    offsite,
  });

  it("copies each new dump to S3 under its database's own folder, and keeps the dump on the server", async () => {
    const bytes = Buffer.from("PGDMP-first-dump");
    const { objects, offsite } = bucket();
    const s = server({ "postgres-20261226-120000.dump": bytes });
    const deps = depsWith(s.session, offsite);
    const view = await createDatabase(userId, { serverId, engine: "postgres", name: "copied", offsiteBackups: true }, deps);
    expect(view.offsiteBackups).toBe(true);
    expect(await backupDatabase(userId, view.id, deps)).toEqual({
      file: "postgres-20261226-120000.dump",
      offsite: { copied: ["postgres-20261226-120000.dump"], failed: [] },
    });
    expect([...objects.keys()]).toEqual([`egg/databases/${view.id}/postgres-20261226-120000.dump`]);
    expect(objects.get(`egg/databases/${view.id}/postgres-20261226-120000.dump`)).toEqual(bytes);
    expect(s.events).toEqual(["cat postgres-20261226-120000.dump"]);
  });

  it("reports a failed upload with its dump, which stays on the server, and copies it by hand once S3 answers", async () => {
    const { objects, flags, offsite } = bucket();
    const s = server({ "postgres-20261226-120000.dump": Buffer.from("dump") });
    const deps = depsWith(s.session, offsite);
    const view = await createDatabase(userId, { serverId, engine: "postgres", name: "copy-fails", offsiteBackups: true }, deps);
    flags.failUploads = true;
    expect(await backupDatabase(userId, view.id, deps)).toEqual({
      file: "postgres-20261226-120000.dump",
      offsite: { copied: [], failed: [{ file: "postgres-20261226-120000.dump", error: "S3 answered HTTP 503 (SlowDown)" }] },
    });
    expect(objects.size).toBe(0);
    flags.failUploads = false;
    expect(await copyDatabaseOffsite(userId, view.id, deps)).toEqual({ copied: ["postgres-20261226-120000.dump"], failed: [] });
    expect(objects.size).toBe(1);

    const off = await createDatabase(userId, { serverId, engine: "postgres", name: "copy-off" }, deps);
    expect(await status(copyDatabaseOffsite(userId, off.id, deps))).toBe(409);
  });

  it("reads no more of a dump than the server listed, and nothing of one too large for S3", async () => {
    const file = "postgres-20261226-120000.dump";
    const bytes = Buffer.from("PGDMP-longer-than-listed");
    const cases = [
      { name: "grows", listed: 4, events: [`cat ${file}`], error: /changed while it was being copied/ },
      { name: "huge", listed: 5 * 1024 * 1024 * 1024 + 1, events: [], error: /larger than 5 GiB/ },
    ];
    for (const c of cases) {
      const { objects, offsite } = bucket();
      const s = server({ [file]: bytes }, file, { [file]: c.listed });
      const deps = depsWith(s.session, offsite);
      const view = await createDatabase(userId, { serverId, engine: "postgres", name: c.name, offsiteBackups: true }, deps);
      const result = await copyDatabaseOffsite(userId, view.id, deps);
      expect(result.copied).toEqual([]);
      expect(result.failed[0].error).toMatch(c.error);
      expect(s.events).toEqual(c.events);
      expect(objects.size).toBe(0);
    }
  });

  it("restores from an S3 copy: puts it back with its own time, then restores after the safety dump", async () => {
    const file = "postgres-20261224-030000.dump";
    const bytes = Buffer.from("PGDMP-older");
    const { objects, offsite } = bucket();
    const s = server({});
    const deps = depsWith(s.session, offsite);
    const view = await createDatabase(userId, { serverId, engine: "postgres", name: "from-s3" }, deps);
    objects.set(`egg/databases/${view.id}/${file}`, bytes);

    expect(await restoreDatabase(userId, view.id, { file, confirmName: "from-s3", source: "offsite" }, deps)).toEqual({
      restored: file,
      safetyDump: "postgres-20261226-101500.dump",
      source: "offsite",
    });
    expect(s.staged.get(file)).toEqual(bytes);
    expect(s.commands[0]).toContain("TZ=UTC touch -t 202612240300.00");
    expect(s.events).toEqual([`stage ${file}`, "restore"]);

    // A copy that is not in S3 changes nothing on the server.
    const before = s.scripts.length;
    expect(await status(restoreDatabase(userId, view.id, { file: "postgres-20261201-030000.dump", confirmName: "from-s3", source: "offsite" }, deps))).toBe(404);
    expect(s.scripts).toHaveLength(before);
  });

  it("lists only this database's copies, says why there are none when S3 is not set up, and refuses copies without it", async () => {
    const { objects, offsite } = bucket();
    const deps = depsWith(server({}).session, offsite);
    const a = await createDatabase(userId, { serverId, engine: "redis", name: "list-a" }, deps);
    const b = await createDatabase(userId, { serverId, engine: "redis", name: "list-b" }, deps);
    objects.set(`egg/databases/${a.id}/redis-20261224-030000.rdb`, Buffer.from("rdb"));
    objects.set(`egg/databases/${b.id}/redis-20261225-030000.rdb`, Buffer.from("rdb2"));
    objects.set(`egg/databases/${a.id}/notes.txt`, Buffer.from("x"));
    expect(await listOffsiteCopies(userId, a.id, deps)).toEqual({
      enabled: false,
      configured: true,
      problem: null,
      copies: [{ file: "redis-20261224-030000.rdb", sizeBytes: 3, createdAt: "2026-12-26T03:00:00.000Z" }],
    });

    const unset: DatabaseDeps = depsWith(server({}).session, {
      storage: () => {
        throw new HttpError(400, "Database copies go to the S3 storage Egg's own backups use. Ask whoever runs Egg to set the BACKUP_S3_* settings.", "storage_missing");
      },
    });
    expect(await listOffsiteCopies(userId, a.id, unset)).toMatchObject({ configured: false, copies: [] });
    expect(await status(updateDatabase(userId, a.id, { offsiteBackups: true }, unset))).toBe(400);
    expect(await status(createDatabase(userId, { serverId, engine: "redis", name: "no-storage", offsiteBackups: true }, unset))).toBe(400);
    expect(await ctx.db.select().from(schema.databases).where(eq(schema.databases.name, "no-storage"))).toHaveLength(0);
  });

  it("the hourly sweep copies new dumps of running databases that have copies on, and skips the others", async () => {
    const { objects, offsite } = bucket();
    const s = server({ "postgres-20261226-120000.dump": Buffer.from("swept") });
    const deps = depsWith(s.session, offsite);
    const on = await createDatabase(userId, { serverId, engine: "postgres", name: "sweep-on", offsiteBackups: true }, deps);
    const off = await createDatabase(userId, { serverId, engine: "postgres", name: "sweep-off" }, deps);
    const stopped = await createDatabase(userId, { serverId, engine: "postgres", name: "sweep-stopped", offsiteBackups: true }, deps);
    await stopDatabase(userId, stopped.id, deps);

    const results = await runScheduledDatabaseOffsiteCopies(deps);
    expect(results.find((r) => r.databaseId === on.id)).toEqual({ databaseId: on.id, status: "completed" });
    expect(results.some((r) => r.databaseId === off.id || r.databaseId === stopped.id)).toBe(false);
    expect(objects.has(`egg/databases/${on.id}/postgres-20261226-120000.dump`)).toBe(true);
    expect([...objects.keys()].some((key) => key.includes(off.id) || key.includes(stopped.id))).toBe(false);
  });

  const queued = () => ctx.db.select().from(schema.databaseOffsitePurges);

  it("deletes only the deleted database's own copies, and keeps retrying when S3 refuses", async () => {
    const { objects, flags, offsite } = bucket();
    const deps = depsWith(server({}).session, offsite);
    const gone = await createDatabase(userId, { serverId, engine: "redis", name: "purge-gone" }, deps);
    const kept = await createDatabase(userId, { serverId, engine: "redis", name: "purge-kept" }, deps);
    objects.set(`egg/databases/${gone.id}/redis-20261224-030000.rdb`, Buffer.from("a"));
    objects.set(`egg/databases/${kept.id}/redis-20261224-030000.rdb`, Buffer.from("b"));
    objects.set("egg/egg-backup.db.gz", Buffer.from("c"));

    flags.failRemoves = true;
    expect(await deleteDatabase(userId, gone.id, { confirmName: "purge-gone", deleteData: true }, deps)).toMatchObject({ deleted: true, offsiteCopies: "pending" });
    expect((await queued()).find((row) => row.databaseId === gone.id)).toMatchObject({ attempts: 1, lastError: "S3 answered HTTP 403 (AccessDenied)" });
    expect(objects.size).toBe(3);

    flags.failRemoves = false;
    await runScheduledDatabaseOffsiteCopies(deps);
    expect([...objects.keys()].sort()).toEqual([`egg/databases/${kept.id}/redis-20261224-030000.rdb`, "egg/egg-backup.db.gz"].sort());
    expect((await queued()).some((row) => row.databaseId === gone.id)).toBe(false);
  });

  it("keeps the S3 copies when the data is kept", async () => {
    const { objects, offsite } = bucket();
    const deps = depsWith(server({}).session, offsite);
    const view = await createDatabase(userId, { serverId, engine: "redis", name: "keep-copies" }, deps);
    objects.set(`egg/databases/${view.id}/redis-20261224-030000.rdb`, Buffer.from("a"));
    await deleteDatabase(userId, view.id, { confirmName: "keep-copies" }, deps);
    await runScheduledDatabaseOffsiteCopies(deps);
    expect(objects.size).toBe(1);
    expect((await queued()).some((row) => row.databaseId === view.id)).toBe(false);
  });

  it("queues a database removed by a cascade, such as with its account or server record", async () => {
    const { objects, offsite } = bucket();
    const deps = depsWith(server({}).session, offsite);
    const spare = await createServer(userId, "cascade-nest");
    await ctx.db.update(schema.servers).set({ status: "connected" }).where(eq(schema.servers.id, spare.id));
    const view = await createDatabase(userId, { serverId: spare.id, engine: "redis", name: "cascaded" }, deps);
    objects.set(`egg/databases/${view.id}/redis-20261224-030000.rdb`, Buffer.from("a"));
    await ctx.db.delete(schema.servers).where(eq(schema.servers.id, spare.id));
    expect(await purgeDeletedDatabaseCopies(deps, view.id)).toEqual([{ databaseId: view.id, status: "deleted" }]);
    expect(objects.size).toBe(0);
  });
});

describe("a database that never ran", () => {
  it("does not attach another database's volume", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "egg-dbvolume-"));
    try {
      // A docker on which every command succeeds, so the data volume exists.
      await writeFile(path.join(home, "docker"), "#!/bin/sh\nexit 0\n");
      await chmod(path.join(home, "docker"), 0o755);
      const target = { id: "new-database", name: "shop", engine: "postgres" as const, version: "17", hostPort: 15432, backupKeep: 7, scope: "abc123", home };
      const setup = () =>
        spawnSync("bash", ["-s"], {
          input: databaseSetupScript(target, "a".repeat(32), { up: false, fresh: true }),
          env: { ...process.env, PATH: `${home}:${process.env.PATH}` },
          encoding: "utf8",
        });
      const dir = databaseDir(home, target.name);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "compose.yaml"), '{"app.egg.database":"old-database"}');
      expect(setup().status).toBe(41);
      expect(await readFile(path.join(dir, "compose.yaml"), "utf8")).toContain("old-database");

      // Its own folder: the setup that made the volume got that far.
      await writeFile(path.join(dir, "compose.yaml"), '{"app.egg.database":"new-database"}');
      expect(setup().status).toBe(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("is checked by Start, also after a Stop", async () => {
    const created = fake();
    const database = await createDatabase(userId, { serverId, engine: "postgres", name: "never-ran" }, created.deps);
    await ctx.db.update(schema.databases).set({ state: "failed" }).where(eq(schema.databases.id, database.id));
    expect((await stopDatabase(userId, database.id, fake().deps)).state).toBe("failed");
    const started = fake();
    await startDatabase(userId, database.id, started.deps);
    expect(started.scripts[0]).toContain("docker volume inspect");
  });

  it("reports an earlier database's data as kept when it is deleted with its data", async () => {
    const database = await createDatabase(userId, { serverId, engine: "postgres", name: "shared-name" }, fake().deps);
    await ctx.db.update(schema.databases).set({ state: "failed" }).where(eq(schema.databases.id, database.id));
    const removed = fake(() => ({ code: 0, stdout: `${KEPT_EARLIER_DATA}, so its volume was kept.\n` }));
    const result = await deleteDatabase(userId, database.id, { confirmName: "shared-name", deleteData: true }, removed.deps);
    expect(removed.scripts[0]).toContain(KEPT_EARLIER_DATA);
    expect(result).toMatchObject({ deleted: true, dataDeleted: false, keptVolume: database.volume });
  });
});
