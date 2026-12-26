import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { desc, eq } from "drizzle-orm";
import type { Principal, Scope } from "@/server/api-tokens";
import { callEndpoint } from "@/server/api-v1";
import { NOTIFICATION_DESTINATION_ENDPOINTS } from "@/server/api-v1-notification-destinations";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { announceRuleAlert, createAlertRule } from "@/server/notify";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { safePost } from "@/server/webhook-net";

// A send must never leave the machine. The delivery row is still written by the real service.
vi.mock("@/server/webhook-net", async (original) => ({
  ...(await original<typeof import("@/server/webhook-net")>()),
  safePost: vi.fn(async () => ({ status: 200 })),
}));

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let ownerId: string;
let outsiderId: string;
let projectId: string;
let destinationId: string;

const URL_SECRET = "destination-secret-path";

const principal = (userId: string): Principal => ({
  userId,
  tokenId: "test-token",
  scopes: ["notifications:read", "notifications:write"] satisfies Scope[],
});
const call = (id: string, raw: unknown, p = principal(ownerId)) =>
  callEndpoint(p, NOTIFICATION_DESTINATION_ENDPOINTS.find((entry) => entry.id === id)!, raw);

beforeAll(async () => {
  ctx = await useFreshDb();
  ownerId = (await upsertUser({ id: "destinations-owner", name: "Owner", email: null, slackId: null })).id;
  outsiderId = (await upsertUser({ id: "destinations-outsider", name: "Outsider", email: null, slackId: null })).id;
  const serverId = (await createServer(ownerId, "destinations-api")).id;
  projectId = (await createProject(ownerId, { serverId, name: "Routed app", slug: "routed-app", repoUrl: "https://github.com/sam/routed.git", runtime: "node", port: 3812 })).id;
});

afterAll(async () => {
  await ctx.cleanup();
});

describe("notification destinations over the API", () => {
  it("creates a destination, shows only its host, and marks the activity entry as made by the token", async () => {
    const created = (await call("create_notification_destination", { name: "Ops", kind: "webhook", url: `https://hooks.example.com/${URL_SECRET}` })) as { destination: { id: string } };
    destinationId = created.destination.id;
    expect(created.destination).toMatchObject({ name: "Ops", kind: "webhook", host: "hooks.example.com", enabled: true });

    const listed = await call("list_notification_destinations", {});
    expect(listed).toMatchObject({ destinations: [{ id: destinationId }] });
    expect(JSON.stringify([created, listed])).not.toContain(URL_SECRET);

    const entry = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "destination.create")).orderBy(desc(schema.auditLog.id)).get();
    expect(JSON.parse(entry!.meta!)).toMatchObject({ via: "api", token: "test-token" });
  });

  it("refuses a URL the kind does not allow", async () => {
    await expect(call("create_notification_destination", { name: "Chat", kind: "discord", url: "https://example.com/not-discord" })).rejects.toMatchObject({ status: 400 });
  });

  it("changes the name, address and state, and sends the test message to the new address", async () => {
    expect(await call("update_notification_destination", { destinationId, name: "Ops room", url: "https://relay.example.org/in" }))
      .toMatchObject({ destination: { name: "Ops room", host: "relay.example.org", enabled: true } });
    expect(await call("test_notification_destination", { destinationId })).toMatchObject({ delivery: { destinationId, status: "success" } });
    expect(String(vi.mocked(safePost).mock.lastCall![0])).toBe("https://relay.example.org/in");
  });

  it("replays a failed alert to an enabled destination and skips what cannot be rebuilt", async () => {
    await call("set_project_notification_destination", { projectId, destinationId, events: ["alerts"] });
    const rule = await createAlertRule(ownerId, projectId, { name: "Busy", metric: "cpu", threshold: 80 });
    const project = { id: projectId, slug: "routed-app", name: "Routed app" };
    vi.mocked(safePost).mockRejectedValueOnce(new Error("receiver is down")).mockRejectedValueOnce(new Error("receiver is down"));
    await announceRuleAlert(project, rule, "fire", "CPU is at 90%");
    // A test message keeps nothing to rebuild it from.
    expect(await call("test_notification_destination", { destinationId })).toMatchObject({ delivery: { status: "failed" } });

    await call("update_notification_destination", { destinationId, enabled: false });
    await expect(call("replay_destination_events", { destinationId })).rejects.toMatchObject({ status: 409 });
    await call("update_notification_destination", { destinationId, enabled: true });

    const sends = vi.mocked(safePost).mock.calls.length;
    expect(await call("replay_destination_events", { destinationId })).toEqual({ destinationId, replayed: 1, skipped: 1, failures: [] });
    expect(vi.mocked(safePost).mock.calls.length).toBe(sends + 1);
    expect(JSON.parse(String(vi.mocked(safePost).mock.lastCall![2]))).toMatchObject({ event: "alert.rule", title: "Replay: Routed app: Busy fired", detail: "CPU is at 90%" });
  });

  it("routes a project, replaces the events, and removes the route", async () => {
    const route = async (events: string[]) => call("set_project_notification_destination", { projectId, destinationId, events });
    await route(["alerts"]);
    await route(["deployments"]);
    expect(await call("list_project_notification_destinations", { projectId }))
      .toMatchObject({ routes: [{ destination: { id: destinationId }, events: ["deployments"] }] });

    expect(await call("remove_project_notification_destination", { projectId, destinationId })).toEqual({ deleted: true, projectId, destinationId });
    expect(await call("list_project_notification_destinations", { projectId })).toEqual({ routes: [] });
    await expect(call("remove_project_notification_destination", { projectId, destinationId })).rejects.toMatchObject({ status: 404 });
  });

  it("keeps another account's token away from the destination, then lets the owner delete it", async () => {
    const stranger = principal(outsiderId);
    for (const [id, raw] of [
      ["update_notification_destination", { destinationId, name: "Taken over" }],
      ["test_notification_destination", { destinationId }],
      ["replay_destination_events", { destinationId }],
      ["delete_notification_destination", { destinationId }],
    ] as const) {
      await expect(call(id, raw, stranger), id).rejects.toMatchObject({ status: 404 });
    }
    expect(await call("list_notification_destinations", {}, stranger)).toEqual({ destinations: [] });

    expect(await call("delete_notification_destination", { destinationId })).toEqual({ deleted: true, destinationId });
    expect(await call("list_notification_destinations", {})).toEqual({ destinations: [] });
  });
});
