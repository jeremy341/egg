import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@/server/db";
import { createWorkspace, createWorkspaceInput, listUserWorkspaces, listWorkspaceNotes } from "@/server/grafts/greenhouse";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
const now = new Date("2026-11-01T00:00:00Z");

beforeAll(async () => {
  ctx = await useFreshDb();
  await ctx.db.insert(schema.users).values(["owner", "former"].map((id) => ({ id, hackClubId: id, name: id, createdAt: now })));
  await ctx.db.insert(schema.servers).values({ id: "s", userId: "owner", nestUsername: "owner", host: "h", publicKey: "k", privateKeyEnc: "x", keyFingerprint: "f", createdAt: now });
  await ctx.db.insert(schema.projects).values({ id: "p", userId: "owner", serverId: "s", slug: "p", name: "P", repoUrl: "https://github.com/a/b", runtime: "node", port: 3000, createdAt: now, updatedAt: now });
  await ctx.db.insert(schema.projectMembers).values({ projectId: "p", userId: "former", role: "admin", createdAt: now });
  await ctx.db.insert(schema.graftGreenhouseWorkspaces).values(
    ["owner", "former"].map((userId) => ({ id: userId, userId, projectId: "p", title: "t", goal: "g", createdAt: now, updatedAt: now }))
  );
});
afterAll(async () => ctx.cleanup());

describe("listUserWorkspaces", () => {
  it("hides a workspace on a project its author can no longer open", async () => {
    expect(await listUserWorkspaces("former")).toEqual([]);
    expect((await listUserWorkspaces("owner")).map((w) => w.id)).toEqual(["owner"]);
  });
});

describe("createWorkspace", () => {
  it("accepts a body the route has already parsed, with no branch", async () => {
    const parsed = createWorkspaceInput.parse({ projectId: "p", title: "No branch", goal: "g" });
    await expect(createWorkspace("owner", parsed)).resolves.toEqual(expect.any(String));
  });
});

describe("listWorkspaceNotes", () => {
  it("shows the newest 300 notes, oldest first", async () => {
    await ctx.db.insert(schema.graftGreenhouseNotes).values(
      Array.from({ length: 302 }, (_, i) => ({
        id: `n${i}`, workspaceId: "owner", authorId: "owner", body: String(i), createdAt: new Date(now.getTime() + i * 1000),
      }))
    );
    const notes = await listWorkspaceNotes("owner");
    expect(notes).toHaveLength(300);
    expect([notes[0].body, notes[299].body]).toEqual(["2", "301"]);
  });
});
