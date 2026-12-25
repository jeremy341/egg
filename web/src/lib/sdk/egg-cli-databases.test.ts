import { describe, expect, it } from "vitest";
import type { FetchInit, FetchLike, FetchResponse } from "./egg";
import { run } from "../../../scripts/egg-cli.mjs";

const ENV = { EGG_TOKEN: "egg_db_test_secret_123", EGG_URL: "https://egg.example.com" };
const project = { id: "p_1", slug: "shop", name: "Shop" };
const database = {
  id: "db_1", name: "shop-db", engine: "postgres", version: "17", image: "postgres:17-alpine", serverId: "s_1", serverAddress: "sam.nest.example",
  projectId: "p_1", projectName: "Shop", projectSlug: "shop", envName: "DATABASE_URL", hostPort: 15432, state: "running", lastError: null, stoppedAt: null,
  backupHour: 3, backupKeep: 7, container: "eggdb-shop-db-a1b2c3d4", volume: "eggdb-shop-db-a1b2c3d4_data", folder: "~/.egg/.databases/shop-db",
  shellCommand: "docker exec -it eggdb-shop-db-a1b2c3d4 psql -U egg app", createdAt: "2026-12-25T00:00:00.000Z", updatedAt: "2026-12-25T00:00:00.000Z",
};

function reply(status: number, body: unknown): FetchResponse {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body) };
}

async function egg(argv: string[], table: Record<string, FetchResponse>) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetch: FetchLike = async (rawUrl: string, init: FetchInit) => {
    const url = new URL(rawUrl);
    calls.push({ method: init.method, path: url.pathname + url.search, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    return table[`${init.method} ${url.pathname}`] ?? reply(404, { error: { code: "not_found", message: "no route" } });
  };
  let out = "";
  let err = "";
  const code = await run(argv, {
    env: ENV,
    fetch,
    stdout: { isTTY: true, write: (text: string) => void (out += text) },
    stderr: { write: (text: string) => void (err += text) },
  });
  return { code, out, err, calls };
}

const LIST = { "GET /api/v1/databases": reply(200, { databases: [database] }), "GET /api/v1/projects": reply(200, { projects: [project] }) };

describe("db CLI", () => {
  it("creates a Postgres linked to a project by slug, with the schedule turned off", async () => {
    const r = await egg(["db", "create", "--server", "s_1", "--engine", "postgres", "--project", "shop", "--backup-hour", "off", "--keep", "3"], {
      ...LIST,
      "POST /api/v1/databases": reply(201, { database }),
    });
    expect(r.code).toBe(0);
    expect(r.calls.at(-1)).toMatchObject({ method: "POST", path: "/api/v1/databases", body: { serverId: "s_1", engine: "postgres", projectId: "p_1", backupHour: null, backupKeep: 3 } });
    expect(r.out).toContain("Deploy shop so it receives DATABASE_URL");
  });

  it("finds a database by name and restores only with the exact name", async () => {
    const refused = await egg(["db", "restore", "shop-db", "postgres-20261224-030000.dump", "--confirm", "shop"], LIST);
    expect(refused.code).not.toBe(0);
    expect(refused.calls.some((c) => c.method === "POST")).toBe(false);

    const r = await egg(["db", "restore", "shop-db", "postgres-20261224-030000.dump", "--confirm", "shop-db"], {
      ...LIST,
      "POST /api/v1/databases/db_1/restore": reply(200, { restored: "postgres-20261224-030000.dump", safetyDump: "postgres-20261225-101500.dump" }),
    });
    expect(r.code).toBe(0);
    expect(r.calls.at(-1)?.body).toEqual({ file: "postgres-20261224-030000.dump", confirmName: "shop-db" });
    expect(r.out).toContain("postgres-20261225-101500.dump");
  });

  it("keeps the data on delete unless --delete-data is passed", async () => {
    const DELETE = { ...LIST, "DELETE /api/v1/databases/db_1": reply(200, { deleted: true, dataDeleted: false, keptVolume: database.volume, message: "Kept the data volume." }) };
    const kept = await egg(["db", "delete", "shop-db", "--confirm", "shop-db"], DELETE);
    expect(kept.calls.at(-1)?.body).toEqual({ confirmName: "shop-db" });
    const wiped = await egg(["db", "delete", "shop-db", "--confirm", "shop-db", "--delete-data"], DELETE);
    expect(wiped.calls.at(-1)?.body).toEqual({ confirmName: "shop-db", deleteData: true });
  });

  it("creates an image app without a repository", async () => {
    const r = await egg(["projects", "create-image", "--name", "web", "--server", "s_1", "--image", "ghcr.io/acme/web:1.2.0", "--container-port", "8080", "--pull-policy", "always"], {
      "POST /api/v1/projects": reply(201, { project: { id: "p_2", slug: "web" } }),
    });
    expect(r.code).toBe(0);
    expect(r.calls[0].body).toEqual({ name: "web", serverId: "s_1", repoUrl: "", deploymentMode: "image", imageRef: "ghcr.io/acme/web:1.2.0", containerPort: 8080, pullPolicy: "always" });
  });
});
