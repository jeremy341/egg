import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Principal, Scope } from "@/server/api-tokens";
import { callEndpoint } from "@/server/api-v1";
import { ALERT_RULE_ENDPOINTS } from "@/server/api-v1-alert-rules";
import { upsertUser } from "@/server/auth/session";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let ownerId: string;
let outsiderId: string;
let projectId: string;
let otherProjectId: string;
let ruleId: string;

const principal = (userId: string): Principal => ({ userId, tokenId: "test-token", scopes: ["alerts:read", "alerts:write"] satisfies Scope[] });
const call = (id: string, raw: unknown, p = principal(ownerId)) =>
  callEndpoint(p, ALERT_RULE_ENDPOINTS.find((entry) => entry.id === id)!, raw);
// The create endpoint asks for both durations.
const now = { holdSeconds: 0, resolveSeconds: 0 };
const rules = async () => ((await call("list_alert_rules", { projectId })) as { rules: Record<string, unknown>[] }).rules;

beforeAll(async () => {
  ctx = await useFreshDb();
  ownerId = (await upsertUser({ id: "alert-api-owner", name: "Owner", email: null, slackId: null })).id;
  outsiderId = (await upsertUser({ id: "alert-api-outsider", name: "Outsider", email: null, slackId: null })).id;
  const serverId = (await createServer(ownerId, "alert-api")).id;
  const app = (name: string, port: number) =>
    createProject(ownerId, { serverId, name, slug: name, repoUrl: `https://github.com/sam/${name}.git`, runtime: "node", port });
  projectId = (await app("watched", 3813)).id;
  otherProjectId = (await app("unwatched", 3814)).id;
});

afterAll(async () => {
  await ctx.cleanup();
});

describe("alert rules over the API", () => {
  it("creates a rule and lists it", async () => {
    const { rule } = (await call("create_alert_rule", { projectId, name: "Busy", metric: "cpu", threshold: 80, ...now })) as { rule: { id: string } };
    ruleId = rule.id;
    expect(rule).toMatchObject({ name: "Busy", metric: "cpu", threshold: 80, holdSeconds: 0, resolveSeconds: 0, enabled: true, firing: false });
    expect(await rules()).toMatchObject([{ id: ruleId, name: "Busy" }]);
  });

  it("refuses a threshold the metric cannot reach and changes nothing", async () => {
    await expect(call("create_alert_rule", { projectId, name: "Too high", metric: "memory", threshold: 101, ...now })).rejects.toMatchObject({ status: 400 });
    await expect(call("update_alert_rule", { projectId, ruleId, threshold: 101 })).rejects.toMatchObject({ status: 400 });
    expect(await rules()).toMatchObject([{ id: ruleId, threshold: 80 }]);
  });

  it("changes only the fields that were sent", async () => {
    expect(await call("update_alert_rule", { projectId, ruleId, threshold: 90, enabled: false }))
      .toMatchObject({ rule: { name: "Busy", metric: "cpu", threshold: 90, enabled: false } });
    expect(await rules()).toMatchObject([{ threshold: 90, enabled: false, name: "Busy" }]);
  });

  it("does not reach the rule from another account or another project", async () => {
    const stranger = principal(outsiderId);
    await expect(call("list_alert_rules", { projectId }, stranger)).rejects.toMatchObject({ status: 404 });
    await expect(call("update_alert_rule", { projectId, ruleId, threshold: 50 }, stranger)).rejects.toMatchObject({ status: 404 });
    await expect(call("delete_alert_rule", { projectId, ruleId }, stranger)).rejects.toMatchObject({ status: 404 });
    await expect(call("update_alert_rule", { projectId: otherProjectId, ruleId, threshold: 50 })).rejects.toMatchObject({ status: 404 });
    await expect(call("delete_alert_rule", { projectId: otherProjectId, ruleId })).rejects.toMatchObject({ status: 404 });
    expect(await rules()).toMatchObject([{ id: ruleId, threshold: 90 }]);
  });

  it("deletes the rule", async () => {
    expect(await call("delete_alert_rule", { projectId, ruleId })).toEqual({ deleted: true, ruleId });
    expect(await rules()).toEqual([]);
    await expect(call("delete_alert_rule", { projectId, ruleId })).rejects.toMatchObject({ status: 404 });
  });
});
