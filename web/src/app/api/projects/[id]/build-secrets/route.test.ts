import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { upsertUser } from "@/server/auth/session";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { GET } from "./route";
import { DELETE, PUT } from "./[name]/route";

const session = vi.hoisted(() => ({ user: null as { id: string; name: string } | null }));
vi.mock("@/server/auth/current", () => ({ getCurrentUser: vi.fn(async () => session.user), requireUser: vi.fn() }));

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let owner: { id: string; name: string };
let stranger: { id: string; name: string };
let id: string;

beforeAll(async () => {
  ctx = await useFreshDb();
  owner = await upsertUser({ id: "bs-route-owner", name: "Owner", email: null, slackId: null });
  stranger = await upsertUser({ id: "bs-route-stranger", name: "Stranger", email: null, slackId: null });
  const serverId = (await createServer(owner.id, "bs-route")).id;
  id = (await createProject(owner.id, { serverId, name: "Secrets", repoUrl: "https://github.com/sam/secrets.git", runtime: "node", port: 3961 })).id;
});
afterAll(async () => ctx.cleanup());

const url = `http://localhost:3000/api/projects/p/build-secrets`;
const put = (body: unknown, origin?: string) =>
  PUT(new NextRequest(`${url}/NPM_TOKEN`, { method: "PUT", body: JSON.stringify(body), headers: origin ? { origin } : {} }), {
    params: Promise.resolve({ id, name: "NPM_TOKEN" }),
  });
const list = () => GET(new NextRequest(url), { params: Promise.resolve({ id }) });
const remove = () => DELETE(new NextRequest(`${url}/NPM_TOKEN`, { method: "DELETE" }), { params: Promise.resolve({ id, name: "NPM_TOKEN" }) });

describe("build secret session routes", () => {
  it("lets only the signed-in owner manage secrets and never returns a value", async () => {
    session.user = null;
    expect((await list()).status).toBe(401);

    session.user = stranger;
    expect((await list()).status).toBe(404);
    expect((await put({ value: "x" })).status).toBe(404);
    expect((await remove()).status).toBe(404);

    session.user = owner;
    expect((await put({ value: "x" }, "https://elsewhere.example")).status).toBe(403);
    expect((await put({})).status).toBe(400);
    const saved = await put({ value: "hunter2-value" });
    expect(saved.status).toBe(200);
    const listed = await (await list()).text();
    expect(listed).toContain("NPM_TOKEN");
    expect(listed + (await saved.text())).not.toContain("hunter2-value");
    expect((await remove()).status).toBe(200);
    expect(await (await list()).json()).toEqual({ names: [] });
  });
});
