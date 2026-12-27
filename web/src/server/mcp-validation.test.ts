import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiToken, principalFor } from "@/server/api-tokens";
import { callEndpoint, endpointById } from "@/server/api-v1";
import { upsertUser } from "@/server/auth/session";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
beforeAll(async () => {
  ctx = await useFreshDb();
});
afterAll(async () => ctx.cleanup());

describe("service-level validation", () => {
  it("is a 400, not an internal error, for every transport", async () => {
    const me = await upsertUser({ id: "zod-1", name: "Sam", email: null, slackId: null });
    const { secret } = await createApiToken(me.id, { name: "zod", scopes: ["env:write"] });
    const p = (await principalFor(secret))!;
    // Passes the endpoint's own schema, then fails the service's stricter one.
    const run = callEndpoint(p, endpointById("update_env_set")!, { setId: "set-1" });
    await expect(run).rejects.toMatchObject({ status: 400, code: "validation" });
  });
});
