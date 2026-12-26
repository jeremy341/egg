import { describe, expect, it } from "vitest";
import type { FetchInit, FetchLike, FetchResponse } from "./egg";
import { run } from "../../../scripts/egg-cli.mjs";
import { refusal } from "@/server/test/v1-refusal";

const TOKEN = "egg_orgs_test_token_123456";
const URL_BASE = "https://egg.example.com";
const ENV = { EGG_TOKEN: TOKEN, EGG_URL: URL_BASE };

function reply(status: number, body: unknown): FetchResponse {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => text };
}

type RouteHandler = (call: { url: URL; init: FetchInit }) => FetchResponse | Promise<FetchResponse>;
type Routes = Record<string, FetchResponse | Error | RouteHandler>;

function routes(table: Routes) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetch: FetchLike = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    calls.push({
      method: init.method,
      path: url.pathname,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    });
    const entry = table[`${init.method} ${url.pathname}`];
    if (!entry) return reply(404, { error: { code: "not_found", message: `No fake route for ${init.method} ${url.pathname}` } });
    if (entry instanceof Error) throw entry;
    return typeof entry === "function" ? entry({ url, init }) : entry;
  };
  return { fetch, calls };
}

async function egg(argv: string[], table: Routes = {}, stdin?: string) {
  const { fetch, calls } = routes(table);
  let out = "";
  let err = "";
  const code: number = await run(argv, {
    env: ENV,
    fetch,
    stdin,
    stdout: { isTTY: true, write: (value: string) => void (out += value) },
    stderr: { write: (value: string) => void (err += value) },
  });
  return { code, out, err, calls };
}

const organization = { id: "org_1", slug: "acme", name: "Acme Org" };
const orgRoute = { "GET /api/v1/organizations/acme": reply(200, { organization }) };
const credentials = {
  credentials: [
    { id: "cred_1", host: "registry.example", username: "robot", password: "stored-secret" },
    { id: "cred_2", host: "elsewhere.example", username: "other", password: "other-secret" },
  ],
};

describe("org commands", () => {
  it("lists organizations and resolves an organization by --org", async () => {
    const listed = await egg(["orgs", "list", "--json"], {
      "GET /api/v1/organizations": reply(200, [organization]),
    });
    expect(listed.code).toBe(0);
    expect(listed.calls).toEqual([{ method: "GET", path: "/api/v1/organizations", body: undefined }]);
    expect(JSON.parse(listed.out)).toEqual([organization]);

    const table = await egg(["orgs", "list"], { "GET /api/v1/organizations": reply(200, [organization]) });
    expect(table.out).toContain("Acme Org");

    const selected = await egg(["orgs", "get", "--org", "acme", "--json"], orgRoute);
    expect(selected.code).toBe(0);
    expect(selected.calls).toEqual([{ method: "GET", path: "/api/v1/organizations/acme", body: undefined }]);
    expect(JSON.parse(selected.out)).toMatchObject({ id: "org_1", name: "Acme Org" });
  });
});

describe("registry login commands", () => {
  // Egg has no organization-wide logins: the API keeps every one on the token owner's account.
  it("lists the account's registry logins and redacts passwords", async () => {
    const r = await egg(["orgs", "registry", "list", "--json", "--show-secrets"], {
      "GET /api/v1/registry-credentials": reply(200, credentials),
    });
    expect(r.code, r.err).toBe(0);
    expect(r.calls.map(({ method, path }) => [method, path])).toEqual([["GET", "/api/v1/registry-credentials"]]);
    const printed = JSON.parse(r.out) as { id: string; host: string; password: string }[];
    expect(printed).toHaveLength(2);
    expect(printed[0]).toMatchObject({ id: "cred_1", host: "registry.example", password: "[redacted]" });
    expect(r.out).not.toContain("stored-secret");
    expect((await egg(["orgs", "registry", "list", "--org", "acme"])).code).toBe(2);
  });

  it("sets a registry credential with --password", async () => {
    const secret = "new-password-secret";
    const r = await egg(["orgs", "registry", "set", "registry.example", "--username", "robot", "--password", secret, "--json"], {
      "PUT /api/v1/registry-credentials": reply(200, { credential: { registry: "registry.example", password: secret } }),
    });
    expect(r.code).toBe(0);
    expect(r.calls.at(-1)).toEqual({
      method: "PUT",
      path: "/api/v1/registry-credentials",
      body: { host: "registry.example", username: "robot", password: secret },
    });
    expect(refusal(r.calls.at(-1)!)).toBeNull();
    expect(r.out).not.toContain(secret);
  });

  it("reads the registry password from stdin and does not print it even when secrets are requested", async () => {
    const secret = "stdin-password-secret";
    const r = await egg(["orgs", "registry", "set", "registry.example", "--username", "robot", "--password-stdin", "--show-secrets"], {
      "PUT /api/v1/registry-credentials": reply(200, { credential: { registry: "registry.example", password: secret } }),
    }, `${secret}\n`);
    expect(r.code).toBe(0);
    expect(r.calls.at(-1)?.body).toMatchObject({ password: secret });
    expect(r.out).not.toContain(secret);
    expect(r.err).not.toContain(secret);
  });

  it("redacts a password echoed in a registry API error", async () => {
    const secret = "rejected-password-secret";
    const r = await egg(["orgs", "registry", "set", "registry.example", "--username", "robot", "--password", secret], {
      "PUT /api/v1/registry-credentials": reply(400, { error: { code: "invalid_registry", message: `Rejected password ${secret}.` } }),
    });
    expect(r.code).toBe(1);
    expect(r.err).not.toContain(secret);
  });

  it("rejects a missing or incorrect registry host confirmation before deleting", async () => {
    const missing = await egg(["orgs", "registry", "remove", "cred_1"], {
      "GET /api/v1/registry-credentials": reply(200, credentials),
    });
    expect(missing.code).toBe(2);
    expect(missing.calls).toHaveLength(0);

    const wrong = await egg(["orgs", "registry", "remove", "cred_1", "--confirm", "acme"], {
      "GET /api/v1/registry-credentials": reply(200, credentials),
    });
    expect(wrong.code).toBe(2);
    expect(wrong.calls.some(({ method }) => method === "DELETE")).toBe(false);
  });

  it("deletes only after matching the registry host confirmation", async () => {
    const r = await egg(["orgs", "registry", "remove", "cred_1", "--confirm", "registry.example", "--json"], {
      "GET /api/v1/registry-credentials": reply(200, credentials),
      "DELETE /api/v1/registry-credentials/cred_1": reply(200, { deleted: true }),
    });
    expect(r.code).toBe(0);
    expect(r.calls.at(-1)).toEqual({
      method: "DELETE",
      path: "/api/v1/registry-credentials/cred_1",
      body: { confirmName: "registry.example" },
    });
    expect(refusal(r.calls.at(-1)!)).toBeNull();
  });
});

describe("shared organization registry logins", () => {
  const logins = [{ registry: "ghcr.io", username: "bot", createdAt: "2026-01-02T03:04:05.000Z", updatedAt: "2026-01-02T03:04:05.000Z" }];

  it("lists an organization's logins without any password", async () => {
    const r = await egg(["orgs", "shared-registry", "list", "--org", "acme", "--json"], {
      ...orgRoute,
      "GET /api/v1/organizations/org_1/registry-credentials": reply(200, { logins }),
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual(logins);
    expect(r.out).not.toMatch(/password|secret/i);
  });

  it("sets the write-only secret on the organization and never prints it", async () => {
    const secret = "shared-password-secret";
    const r = await egg(["orgs", "shared-registry", "set", "ghcr.io", "--org", "acme", "--username", "bot", "--password", secret], {
      ...orgRoute,
      "PUT /api/v1/organizations/org_1/registry-credentials/ghcr.io": reply(200, { saved: { registry: "ghcr.io", username: "bot" } }),
    });
    expect(r.code).toBe(0);
    expect(r.calls.at(-1)).toMatchObject({
      method: "PUT",
      path: "/api/v1/organizations/org_1/registry-credentials/ghcr.io",
      body: { username: "bot", secret },
    });
    expect(r.out).not.toContain(secret);
  });

  it("removes only after the exact registry host is confirmed", async () => {
    const refused = await egg(["orgs", "shared-registry", "remove", "ghcr.io", "--org", "acme", "--confirm", "ghcr"], orgRoute);
    expect(refused.code).not.toBe(0);
    expect(refused.calls.some((c) => c.method === "DELETE")).toBe(false);

    const removed = await egg(["orgs", "shared-registry", "remove", "ghcr.io", "--org", "acme", "--confirm", "ghcr.io"], {
      ...orgRoute,
      "DELETE /api/v1/organizations/org_1/registry-credentials/ghcr.io": reply(200, { deleted: true, registry: "ghcr.io" }),
    });
    expect(removed.code).toBe(0);
    expect(removed.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/api/v1/organizations/org_1/registry-credentials/ghcr.io" });
  });
});
