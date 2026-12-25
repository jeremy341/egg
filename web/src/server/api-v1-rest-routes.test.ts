import { describe, expect, it } from "vitest";
import { createApiToken, SCOPES } from "@/server/api-tokens";
import { ENDPOINTS } from "@/server/api-v1";
import { upsertUser } from "@/server/auth/session";
import { useFreshDb } from "@/server/test/db";
import { v1Fetch } from "@/server/test/v1-fetch";

const BASE = "http://localhost:3000/api/v1";

describe("REST routes", () => {
  useFreshDb();

  // OpenAPI, the docs, the SDK and the CLI all offer the whole list, so each entry must be mounted.
  // Access protection is the one the owner has not decided on yet.
  it("mounts every listed operation", async () => {
    const unmounted: string[] = [];
    for (const ep of ENDPOINTS) {
      if (ep.path === "/domains/{domainId}/protection") continue;
      // Without a token a mounted operation answers 401.
      const res = await v1Fetch(BASE + ep.path.replace(/\{\w+\}/g, "x"), { method: ep.method });
      if (res.status !== 401) unmounted.push(`${ep.method} ${ep.path} answered ${res.status}`);
    }
    expect(unmounted).toEqual([]);
  }, 120_000);

  it("passes the method, path ids and body to the operation", async () => {
    const user = await upsertUser({ id: "rest-routes", name: "Sam", email: null, slackId: null });
    const { secret } = await createApiToken(user.id, { name: "t", scopes: [...SCOPES], expiresInDays: 7 });
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await v1Fetch(BASE + path, {
        method,
        headers: { authorization: `Bearer ${secret}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    };

    const made = await call("POST", "/environments", { name: "Shared" });
    expect(made.status).toBe(201);
    const id = made.data.environment.id as string;
    expect((await call("DELETE", `/environments/${id}`, { confirmName: "Shared" })).status).toBe(200);
    expect((await call("GET", "/environments")).data.environments).toEqual([]);

    expect(await call("GET", "/no-such-thing")).toMatchObject({ status: 404, data: { error: { code: "not_found" } } });
  });
});
