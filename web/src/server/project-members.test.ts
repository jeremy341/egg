import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@/server/db";
import { addProjectMember } from "@/server/project-members";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let projectId: string;
const t0 = new Date("2026-11-01T12:00:00Z");

beforeAll(async () => {
  ctx = await useFreshDb();
  await ctx.db.insert(schema.users).values([
    { id: "owner", hackClubId: "owner", name: "Owner", email: "owner@example.com", emailVerified: true, createdAt: t0 },
    // Someone who made a password account with another person's address before they arrived.
    { id: "squatter", hackClubId: "pw:squatter", name: "Squatter", email: "Victim@example.com", emailVerified: false, createdAt: t0 },
  ]);
  const server = await createServer("owner", "members");
  projectId = (
    await createProject("owner", {
      name: "App",
      slug: "app",
      serverId: server.id,
      repoUrl: "https://github.com/owner/app.git",
      runtime: "node",
      port: 3000,
    })
  ).id;
});
afterAll(async () => ctx.cleanup());

const members = () => ctx.db.select().from(schema.projectMembers).where(eq(schema.projectMembers.projectId, projectId)).all();

describe("adding a project member by email", () => {
  it("never gives the role to an account that has not verified the address", async () => {
    await expect(addProjectMember("owner", projectId, { email: "victim@example.com", role: "admin" })).rejects.toMatchObject({ status: 404 });
    expect(await members()).toEqual([]);
  });

  it("gives it to the verified account, not an earlier unverified one with the same address", async () => {
    await ctx.db.insert(schema.users).values({
      id: "victim", hackClubId: "victim", name: "Victim", email: "victim@example.com", emailVerified: true, createdAt: new Date(t0.getTime() + 1000),
    });
    expect(await addProjectMember("owner", projectId, { email: "victim@example.com", role: "member" })).toEqual({ userId: "victim", role: "member" });
    expect((await members()).map((m) => m.userId)).toEqual(["victim"]);
  });
});
