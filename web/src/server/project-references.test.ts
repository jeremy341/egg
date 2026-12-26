import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@/server/db";
import { resolveProjectReferences, type ReferenceConsumer } from "@/server/project-references";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
const now = new Date("2026-12-01T00:00:00Z");
const web: ReferenceConsumer = { id: "web", userId: "owner", serverId: "s1", deploymentMode: "native" };
const ref = (id: string) => `http://\${project:${id}}/v1`;

beforeAll(async () => {
  ctx = await useFreshDb();
  await ctx.db.insert(schema.users).values(
    ["owner", "stranger"].map((id) => ({ id, hackClubId: id, name: id, email: `${id}@example.com`, createdAt: now }))
  );
  await ctx.db.insert(schema.servers).values(
    ["s1", "s2"].map((id) => ({ id, userId: "owner", nestUsername: id, host: id, publicKey: "key", privateKeyEnc: "sealed", keyFingerprint: `fp-${id}`, createdAt: now }))
  );
  const base = { repoUrl: "https://github.com/a/b", runtime: "node" as const, port: 3000, createdAt: now, updatedAt: now };
  await ctx.db.insert(schema.projects).values([
    { ...base, id: "web", userId: "owner", serverId: "s1", slug: "web", name: "Web" },
    { ...base, id: "api", userId: "owner", serverId: "s1", slug: "api", name: "API", port: 4000 },
    { ...base, id: "cold", userId: "owner", serverId: "s1", slug: "cold", name: "Cold" },
    { ...base, id: "stopped", userId: "owner", serverId: "s1", slug: "stopped", name: "Stopped", stoppedAt: now },
    { ...base, id: "remote", userId: "owner", serverId: "s2", slug: "remote", name: "Remote" },
    { ...base, id: "foreign", userId: "stranger", serverId: "s1", slug: "foreign", name: "Foreign" },
  ]);
  const live = (id: string, projectId: string, port: number) => ({
    id, projectId, env: "production" as const, state: "ready" as const, source: "manual" as const,
    branch: "main", port, releaseId: `${id}-release`, isCurrent: true, createdAt: now,
  });
  await ctx.db.insert(schema.deployments).values([
    live("api-live", "api", 4100),
    live("stopped-live", "stopped", 4200),
    live("remote-live", "remote", 4300),
    live("foreign-live", "foreign", 4400),
    // A preview of the API must never be the address a reference gets.
    { ...live("api-preview", "api", 20001), env: "preview" as const, isCurrent: false },
  ]);
});
afterAll(async () => ctx.cleanup());

describe("resolveProjectReferences", () => {
  it("gives a native production deploy the live release's loopback address and leaves other values alone", async () => {
    const result = await resolveProjectReferences(web, { API_URL: ref("api"), PLAIN: "value" }, "production");
    expect(result.problems).toEqual([]);
    expect(result.env).toEqual({ API_URL: "http://127.0.0.1:4100/v1", PLAIN: "value" });
    expect(result.notes).toEqual(["A project reference connects to API at 127.0.0.1:4100."]);
  });

  it("empties every reference in a preview, so a pull request gets no address", async () => {
    const result = await resolveProjectReferences(web, { API_URL: ref("api") }, "preview");
    expect(result.problems).toEqual([]);
    expect(result.env).toEqual({ API_URL: "http:///v1" });
  });

  it("fails the deploy with a clear reason for an app that cannot be reached", async () => {
    const result = await resolveProjectReferences(
      web,
      { A: ref("remote"), B: ref("stopped"), C: ref("cold") },
      "production"
    );
    expect(result.problems).toEqual([
      "The reference to remote: Remote is on another server. A reference reaches only an app on the same server.",
      "The reference to stopped: Stopped is stopped. Start it, then deploy again.",
      "The reference to cold: Cold has no live production release to connect to. Deploy it first.",
    ]);
  });

  it("gives an app the owner cannot view the same answer as an app that does not exist", async () => {
    const hidden = await resolveProjectReferences(web, { A: ref("foreign") }, "production");
    const missing = await resolveProjectReferences(web, { A: ref("no-such-app") }, "production");
    expect(hidden.problems).toEqual([
      "The reference to foreign: does not name an app that this app's owner can view.",
    ]);
    expect(missing.problems[0]).toBe("The reference to no-such-app: does not name an app that this app's owner can view.");
  });

  it("refuses every reference from a container app, which cannot reach the server's loopback address", async () => {
    const result = await resolveProjectReferences({ ...web, deploymentMode: "dockerfile" }, { A: ref("api") }, "production");
    expect(result.problems).toEqual([
      "The reference to api: this app runs in a container, which cannot reach another app on the server's 127.0.0.1. Only an app that runs directly on the server can use a reference.",
    ]);
  });
});
