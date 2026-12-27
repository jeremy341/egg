import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiToken, principalFor } from "@/server/api-tokens";
import { callEndpoint, endpointById } from "@/server/api-v1";
import { upsertUser } from "@/server/auth/session";
import { runEndpoint } from "@/server/mcp";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
beforeAll(async () => {
  ctx = await useFreshDb();
});
afterAll(async () => ctx.cleanup());

describe("service-level validation", () => {
  it("is a 400, not a retryable internal error, for every transport", async () => {
    const me = await upsertUser({ id: "zod-1", name: "Sam", email: null, slackId: null });
    const { secret } = await createApiToken(me.id, { name: "zod", scopes: ["notifications:write"] });
    const p = (await principalFor(secret))!;
    // Passes the endpoint's own schema, then fails the service's stricter one, which needs at least one field.
    const ep = endpointById("update_notification_destination")!;
    const args = { destinationId: "destination-1" };
    expect(ep.input.safeParse(args).success).toBe(true);
    await expect(callEndpoint(p, ep, args)).rejects.toMatchObject({ status: 400, code: "validation" });
    expect(await runEndpoint(p, ep, args)).toEqual({ payload: "validation: Send at least one field to change.", isError: true });
  });
});
