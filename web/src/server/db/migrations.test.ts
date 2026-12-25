import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { migrateDatabase } from "@/server/db/migrations";

const clients: ReturnType<typeof createClient>[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows can briefly keep a SQLite file open after close().
    }
  }
});

describe("database migrations", () => {
  it.each([false, true])("backfills listener ports without losing existing rows (main migration applied: %s)", async (fromMain) => {
    const dir = mkdtempSync(path.join(tmpdir(), "egg-workload-migration-"));
    dirs.push(dir);
    const migrations = path.join(dir, "drizzle");
    cpSync(path.join(process.cwd(), "drizzle"), migrations, { recursive: true });
    const journalFile = path.join(migrations, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalFile, "utf8"));
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 44);
    if (fromMain) {
      // main shipped this migration on its own, after the four workload/provider timestamps.
      journal.entries.push({ idx: 44, version: "6", when: 1795019743367, tag: "0048_instance_admins", breakpoints: true });
      const adminsSql = readFileSync(path.join(migrations, "0053_instance_admins.sql"), "utf8");
      writeFileSync(path.join(migrations, "0048_instance_admins.sql"), adminsSql.replace(" IF NOT EXISTS", ""));
    }
    writeFileSync(journalFile, JSON.stringify(journal));
    const client = createClient({ url: `file:${path.join(dir, "test.db").replace(/\\/g, "/")}` });
    clients.push(client);
    await client.execute("PRAGMA foreign_keys=ON");
    await migrateDatabase(client, migrations);
    await client.execute("INSERT INTO users (id, hack_club_id, name, created_at) VALUES ('u', 'hc', 'User', 1)");
    await client.execute("INSERT INTO servers (id, user_id, nest_username, host, public_key, private_key_enc, key_fingerprint, created_at) VALUES ('s', 'u', 'user', 'host', 'pub', 'private', 'fingerprint', 1)");
    await client.execute("INSERT INTO projects (id, user_id, server_id, slug, name, repo_url, runtime, port, created_at, updated_at) VALUES ('p', 'u', 's', 'app', 'App', 'https://github.com/a/b', 'node', 3000, 1, 1)");
    await client.execute("INSERT INTO deployments (id, project_id, env, source, branch, port, release_id, created_at) VALUES ('d', 'p', 'production', 'manual', 'main', 3000, 'r', 1)");
    if (fromMain) {
      await client.execute("INSERT INTO instance_admins (user_id, granted_at) VALUES ('u', 1)");
    }
    await migrateDatabase(client, path.join(process.cwd(), "drizzle"));
    expect((await client.execute("SELECT workload_kind, deployment_mode, listen_port FROM projects WHERE id='p'")).rows[0]).toMatchObject({ workload_kind: "web", deployment_mode: "native", listen_port: 3000 });
    expect((await client.execute("SELECT listen_port FROM deployments WHERE id='d'")).rows[0]?.listen_port).toBe(3000);
    if (fromMain) {
      await migrateDatabase(client, path.join(process.cwd(), "drizzle"));
      expect((await client.execute("SELECT user_id FROM instance_admins")).rows).toEqual([{ user_id: "u" }]);
      expect((await client.execute("SELECT source_provider, provider_connection_id, provider_webhook_secret_enc FROM projects")).rows[0]).toMatchObject({
        source_provider: "github", provider_connection_id: null, provider_webhook_secret_enc: null,
      });
      for (const table of ["provider_connections", "provider_webhook_deliveries"]) {
        expect((await client.execute({ sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", args: [table] })).rows).toHaveLength(1);
      }
    }
    expect((await client.execute("PRAGMA foreign_key_check")).rows).toEqual([]);
  });
  it("adds the health check and stop columns to a database at the previous schema", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "egg-health-migration-"));
    dirs.push(dir);
    const migrations = path.join(dir, "drizzle");
    cpSync(path.join(process.cwd(), "drizzle"), migrations, { recursive: true });
    const journalFile = path.join(migrations, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalFile, "utf8"));
    const latest = journal.entries.find((entry: { tag: string }) => entry.tag === "0086_health_checks_and_stop");
    expect(latest).toBeDefined();
    // The schema before this migration: every earlier entry, none of the new columns.
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < latest.idx);
    writeFileSync(journalFile, JSON.stringify(journal));
    const client = createClient({ url: `file:${path.join(dir, "test.db").replace(/\\/g, "/")}` });
    clients.push(client);
    await client.execute("PRAGMA foreign_keys=ON");
    await migrateDatabase(client, migrations);
    const before = (await client.execute("PRAGMA table_info(projects)")).rows.map((row) => row.name);
    expect(before).not.toContain("health_timeout_seconds");
    expect(before).not.toContain("stopped_at");
    await client.execute("INSERT INTO users (id, hack_club_id, name, created_at) VALUES ('u', 'hc', 'User', 1)");
    await client.execute("INSERT INTO servers (id, user_id, nest_username, host, public_key, private_key_enc, key_fingerprint, created_at) VALUES ('s', 'u', 'user', 'host', 'pub', 'private', 'fingerprint', 1)");
    await client.execute("INSERT INTO projects (id, user_id, server_id, slug, name, repo_url, runtime, port, health_path, created_at, updated_at) VALUES ('p', 'u', 's', 'app', 'App', 'https://github.com/a/b', 'node', 3000, '/up', 1, 1)");

    await migrateDatabase(client, path.join(process.cwd(), "drizzle"));
    // Existing projects keep the behaviour they had: the old 3 second request, a 1 second pause, a 45 second wait,
    // the server's own schedule, and not stopped.
    expect((await client.execute(
      "SELECT health_path, health_timeout_seconds, health_interval_seconds, health_deploy_interval_seconds, health_deploy_wait_seconds, health_checked_at, stopped_at FROM projects WHERE id='p'"
    )).rows[0]).toMatchObject({
      health_path: "/up", health_timeout_seconds: 3, health_interval_seconds: null, health_deploy_interval_seconds: 1,
      health_deploy_wait_seconds: 45, health_checked_at: null, stopped_at: null,
    });
    // Running it again changes nothing.
    await migrateDatabase(client, path.join(process.cwd(), "drizzle"));
    expect((await client.execute("PRAGMA foreign_key_check")).rows).toEqual([]);
  }, 90_000);

  it("indexes a database at the previous schema so deletes and the activity feed seek", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "egg-index-migration-"));
    dirs.push(dir);
    const migrations = path.join(dir, "drizzle");
    cpSync(path.join(process.cwd(), "drizzle"), migrations, { recursive: true });
    const journalFile = path.join(migrations, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalFile, "utf8"));
    const latest = journal.entries.find((entry: { tag: string }) => entry.tag === "0087_data_access_indexes");
    expect(latest).toBeDefined();
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < latest.idx);
    writeFileSync(journalFile, JSON.stringify(journal));
    const open = async () => {
      const opened = createClient({ url: `file:${path.join(dir, "test.db").replace(/\\/g, "/")}` });
      clients.push(opened);
      await opened.execute("PRAGMA foreign_keys=ON");
      return opened;
    };
    let client = await open();
    await migrateDatabase(client, migrations);

    // The first two are what SQLite runs for each deployment a delete removes. The last finds an app's live release.
    const queries = {
      jobs_deployment_idx: "SELECT 1 FROM jobs WHERE deployment_id = 'd'",
      image_scan_findings_deployment_idx: "SELECT 1 FROM image_scan_findings WHERE deployment_id = 'd'",
      audit_log_user_at_idx: "SELECT * FROM audit_log WHERE user_id = 'u' ORDER BY at DESC, id DESC LIMIT 50",
      deployments_project_state_idx: "SELECT id FROM deployments WHERE project_id = 'p' AND env = 'production' AND state = 'ready' AND is_current = 1",
    };
    const plan = async (query: string) =>
      (await client.execute(`EXPLAIN QUERY PLAN ${query}`)).rows.map((row) => String(row.detail)).join("; ");
    for (const [name, query] of Object.entries(queries)) expect(await plan(query)).not.toContain(name);

    // An upgrade starts on a new connection: statements still open on this one would block a table rebuild.
    client = await open();
    await migrateDatabase(client, path.join(process.cwd(), "drizzle"));
    for (const [name, query] of Object.entries(queries)) expect(await plan(query)).toContain(name);
    // Running it again changes nothing.
    await migrateDatabase(client, path.join(process.cwd(), "drizzle"));
    expect((await client.execute("PRAGMA foreign_key_check")).rows).toEqual([]);
  }, 90_000);

  it("adds the databases table to a database at the previous schema", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "egg-databases-migration-"));
    dirs.push(dir);
    const migrations = path.join(dir, "drizzle");
    cpSync(path.join(process.cwd(), "drizzle"), migrations, { recursive: true });
    const journalFile = path.join(migrations, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalFile, "utf8"));
    const latest = journal.entries.find((entry: { tag: string }) => entry.tag === "0090_databases");
    expect(latest).toBeDefined();
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < latest.idx);
    writeFileSync(journalFile, JSON.stringify(journal));
    const client = createClient({ url: `file:${path.join(dir, "test.db").replace(/\\/g, "/")}` });
    clients.push(client);
    await client.execute("PRAGMA foreign_keys=ON");
    await migrateDatabase(client, migrations);
    expect((await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'databases'")).rows).toEqual([]);
    await client.execute("INSERT INTO users (id, hack_club_id, name, created_at) VALUES ('u', 'hc', 'User', 1)");
    await client.execute("INSERT INTO servers (id, user_id, nest_username, host, public_key, private_key_enc, key_fingerprint, created_at) VALUES ('s', 'u', 'user', 'host', 'pub', 'private', 'fingerprint', 1)");
    await client.execute("INSERT INTO projects (id, user_id, server_id, slug, name, repo_url, runtime, port, created_at, updated_at) VALUES ('p', 'u', 's', 'app', 'App', 'https://github.com/a/b', 'node', 3000, 1, 1)");

    await migrateDatabase(client, path.join(process.cwd(), "drizzle"));
    const insert = (id: string, name: string, port: number) => client.execute({
      sql: "INSERT INTO databases (id, user_id, server_id, project_id, name, engine, version, password_enc, host_port, env_name, created_at, updated_at) VALUES (?, 'u', 's', 'p', ?, 'postgres', '17', 'sealed', ?, 'DATABASE_URL', 1, 1)",
      args: [id, name, port],
    });
    await insert("d1", "main", 15432);
    expect((await client.execute("SELECT state, backup_keep, backup_hour, stopped_at FROM databases WHERE id = 'd1'")).rows[0]).toMatchObject({
      state: "creating", backup_keep: 7, backup_hour: null, stopped_at: null,
    });
    // One name and one loopback port per server.
    await expect(insert("d2", "main", 15433)).rejects.toThrow(/UNIQUE/);
    await expect(insert("d3", "other", 15432)).rejects.toThrow(/UNIQUE/);
    // Deleting the app unlinks the database; the row, and so the record of its volume, stays.
    await client.execute("DELETE FROM projects WHERE id = 'p'");
    expect((await client.execute("SELECT project_id FROM databases WHERE id = 'd1'")).rows[0]).toMatchObject({ project_id: null });
    // Running it again changes nothing.
    await migrateDatabase(client, path.join(process.cwd(), "drizzle"));
    expect((await client.execute("PRAGMA foreign_key_check")).rows).toEqual([]);
  }, 90_000);

  it("adds the passkey tables to a database at the previous schema without touching its accounts", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "egg-passkey-migration-"));
    dirs.push(dir);
    const migrations = path.join(dir, "drizzle");
    cpSync(path.join(process.cwd(), "drizzle"), migrations, { recursive: true });
    const journalFile = path.join(migrations, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalFile, "utf8"));
    const latest = journal.entries.find((entry: { tag: string }) => entry.tag === "0088_passkeys");
    expect(latest).toBeDefined();
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < latest.idx);
    writeFileSync(journalFile, JSON.stringify(journal));
    const client = createClient({ url: `file:${path.join(dir, "test.db").replace(/\\/g, "/")}` });
    clients.push(client);
    await client.execute("PRAGMA foreign_keys=ON");
    await migrateDatabase(client, migrations);
    const tables = async () =>
      (await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'passkey%' ORDER BY name"))
        .rows.map((row) => row.name);
    expect(await tables()).toEqual([]);
    await client.execute("INSERT INTO users (id, hack_club_id, name, created_at) VALUES ('u', 'hc', 'User', 1)");
    await client.execute("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('s', 'u', 2, 1)");

    await migrateDatabase(client, path.join(process.cwd(), "drizzle"));
    expect(await tables()).toEqual(["passkey_challenges", "passkeys"]);
    expect((await client.execute("SELECT id FROM sessions")).rows).toEqual([{ id: "s" }]);
    await client.execute("INSERT INTO passkeys (id, user_id, credential_id, public_key, name, created_at) VALUES ('p', 'u', 'c', 'k', 'Laptop', 1)");
    expect((await client.execute("SELECT counter, transports, backed_up, last_used_at FROM passkeys")).rows[0])
      .toMatchObject({ counter: 0, transports: "[]", backed_up: 0, last_used_at: null });
    // One credential belongs to one account, and it goes with the account.
    await expect(client.execute("INSERT INTO passkeys (id, user_id, credential_id, public_key, name, created_at) VALUES ('p2', 'u', 'c', 'k', 'Copy', 1)")).rejects.toThrow();
    await client.execute("DELETE FROM users WHERE id = 'u'");
    expect((await client.execute("SELECT id FROM passkeys")).rows).toEqual([]);
    // Running it again changes nothing.
    await migrateDatabase(client, path.join(process.cwd(), "drizzle"));
    expect((await client.execute("PRAGMA foreign_key_check")).rows).toEqual([]);
  }, 90_000);

  it("recovers when first migrations compete across separate connections", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "egg-migration-race-"));
    dirs.push(dir);
    const url = `file:${path.join(dir, "shared.db").replace(/\\/g, "/")}`;
    const first = createClient({ url });
    const second = createClient({ url });
    clients.push(first, second);
    await Promise.all([
      first.execute("PRAGMA busy_timeout = 5000"),
      second.execute("PRAGMA busy_timeout = 5000"),
    ]);

    const results = await Promise.allSettled([
      migrateDatabase(first, path.join(process.cwd(), "drizzle")),
      migrateDatabase(second, path.join(process.cwd(), "drizzle")),
    ]);

    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    const journal = JSON.parse(
      readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")
    ) as { entries: unknown[] };
    const applied = await first.execute("SELECT count(*) AS count FROM __drizzle_migrations");
    expect(Number(applied.rows[0]?.count)).toBe(journal.entries.length);
  });

  it("renames duplicate slugs and nest usernames instead of failing the upgrade", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "egg-duplicate-upgrade-"));
    dirs.push(dir);
    const migrations = path.join(dir, "drizzle");
    cpSync(path.join(process.cwd(), "drizzle"), migrations, { recursive: true });
    const journalFile = path.join(migrations, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalFile, "utf8"));
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 50);
    writeFileSync(journalFile, JSON.stringify(journal));
    const client = createClient({ url: `file:${path.join(dir, "test.db").replace(/\\/g, "/")}` });
    clients.push(client);
    await client.execute("PRAGMA foreign_keys=ON");
    await migrateDatabase(client, migrations);
    // Two users holding the same slug on one server, and the same Nest username
    // on one host: legal before this upgrade, unique-index violations after.
    await client.execute("INSERT INTO users (id, hack_club_id, name, created_at) VALUES ('u1', 'hc1', 'One', 1)");
    await client.execute("INSERT INTO users (id, hack_club_id, name, created_at) VALUES ('u2', 'hc2', 'Two', 1)");
    await client.execute(
      "INSERT INTO servers (id, user_id, nest_username, host, public_key, private_key_enc, key_fingerprint, created_at) VALUES ('s1', 'u1', 'kaj', 'nest.example', 'pub', 'enc', 'fp1', 1)"
    );
    await client.execute(
      "INSERT INTO servers (id, user_id, nest_username, host, public_key, private_key_enc, key_fingerprint, created_at) VALUES ('s2', 'u2', 'kaj', 'nest.example', 'pub', 'enc', 'fp2', 2)"
    );
    await client.execute(
      "INSERT INTO projects (id, user_id, server_id, slug, name, repo_url, runtime, port, created_at, updated_at) VALUES ('p1', 'u1', 's1', 'app', 'App One', 'https://github.com/a/b', 'node', 3000, 1, 1)"
    );
    await client.execute(
      "INSERT INTO projects (id, user_id, server_id, slug, name, repo_url, runtime, port, created_at, updated_at) VALUES ('p2', 'u2', 's1', 'app', 'App Two', 'https://github.com/a/c', 'node', 3001, 2, 2)"
    );
    await migrateDatabase(client, path.join(process.cwd(), "drizzle"));
    const slugs = (await client.execute("SELECT id, slug FROM projects ORDER BY id")).rows;
    expect(slugs).toEqual([
      { id: "p1", slug: "app-r-p1" },
      { id: "p2", slug: "app" },
    ]);
    const usernames = (await client.execute("SELECT id, nest_username FROM servers ORDER BY id")).rows;
    expect(usernames).toEqual([
      { id: "s1", nest_username: "kaj-r-s1" },
      { id: "s2", nest_username: "kaj" },
    ]);
    const indexes = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('projects_server_slug_idx', 'servers_nest_host_idx')"
    );
    expect(indexes.rows).toHaveLength(2);
    expect((await client.execute("PRAGMA foreign_key_check")).rows).toEqual([]);
  });

  it("rethrows a persistent duplicate-schema conflict instead of treating it as success", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "egg-migration-invalid-"));
    dirs.push(dir);
    const migrationsFolder = path.join(dir, "drizzle");
    mkdirSync(path.join(migrationsFolder, "meta"), { recursive: true });
    writeFileSync(
      path.join(migrationsFolder, "meta", "_journal.json"),
      JSON.stringify({
        version: "6",
        dialect: "sqlite",
        entries: [{ idx: 0, version: "6", when: 1, tag: "0000_duplicate", breakpoints: true }],
      })
    );
    writeFileSync(path.join(migrationsFolder, "0000_duplicate.sql"), "CREATE TABLE collision (id integer);");

    const client = createClient({ url: `file:${path.join(dir, "shared.db").replace(/\\/g, "/")}` });
    clients.push(client);
    await client.execute("CREATE TABLE collision (id integer)");

    await expect(migrateDatabase(client, migrationsFolder)).rejects.toThrow();
    const applied = await client.execute("SELECT count(*) AS count FROM __drizzle_migrations");
    expect(Number(applied.rows[0]?.count)).toBe(0);
  });
});
