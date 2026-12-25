import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { GET } from "./route";

const provider = vi.hoisted(() => ({ status: 200 }));
const user = vi.hoisted(() => ({ id: "score-route", name: "Sam" }));

vi.mock("@/server/auth/current", () => ({ getCurrentUser: vi.fn(async () => user), requireUser: vi.fn() }));
vi.mock("@/server/providers/connections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/providers/connections")>();
  return {
    ...actual,
    publicProviderClient: (kind: "gitlab", repoUrl: string) =>
      actual.publicProviderClient(kind, repoUrl, {
        resolve: async () => ["93.184.216.34"],
        transport: async () => ({ status: provider.status, body: (async function* () {})() }),
      }),
  };
});

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let projectId: string;

beforeAll(async () => {
  ctx = await useFreshDb();
  user.id = (await upsertUser({ id: user.id, name: user.name, email: null, slackId: null })).id;
  const serverId = (await createServer(user.id, "score-route")).id;
  projectId = (await createProject(user.id, { serverId, name: "Scored", repoUrl: "https://github.com/sam/scored.git", runtime: "node", port: 3960 })).id;
  await ctx.db.update(schema.projects).set({ sourceProvider: "gitlab", repoUrl: "https://gitlab.com/sam/scored.git" }).where(eq(schema.projects.id, projectId));
});
afterAll(async () => ctx.cleanup());

const read = async (status: number) => {
  provider.status = status;
  const res = await GET(new NextRequest(`http://localhost:3000/api/projects/${projectId}/score`), { params: Promise.resolve({ id: projectId }) });
  return { status: res.status, error: (await res.json()).error as { code: string; message: string } };
};

describe("reading score.yaml from a repository provider", () => {
  it("says the file is missing only when the provider answers 404", async () => {
    expect(await read(404)).toMatchObject({ status: 404, error: { code: "not_found" } });
  });

  it("reports refused credentials and provider outages as upstream errors", async () => {
    for (const status of [401, 403]) {
      const refused = await read(status);
      expect(refused).toMatchObject({ status: 502, error: { code: "upstream" } });
      expect(refused.error.message).toContain("connection");
    }
    expect(await read(503)).toMatchObject({ status: 502, error: { code: "upstream" } });
  });
});
