import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as authorize } from "@/app/api/oauth/authorize/route";
import { proxy } from "@/proxy";
import { registerClient as registerPublicClient } from "@/server/auth/oauth-server";
import { upsertUser } from "@/server/auth/session";
import { pkceChallenge, registerClient } from "@/server/oauth";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/auth/current", () => ({ getCurrentUser: vi.fn(async () => null) }));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => undefined,
}));

const APP = "http://localhost:3000";
const REDIRECT = "http://127.0.0.1:4000/callback";
let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let owned: string;
let open: string;

beforeAll(async () => {
  ctx = await useFreshDb();
  const user = await upsertUser({ id: "resume", name: "Sam", email: null, slackId: null });
  owned = (await registerClient({ userId: user.id, name: "Owned", redirectUris: [REDIRECT], scopes: ["mcp:read"] })).clientId;
  open = (await registerPublicClient({ client_name: "Open", redirect_uris: [REDIRECT] })).client_id;
});
afterAll(async () => ctx.cleanup());

const page = (path: string, cookie: string) => proxy(new NextRequest(`${APP}${path}`, { headers: { cookie } }));

describe("an authorization request made while signed out", () => {
  it.each([
    ["an account's own client", () => owned, "mcp:read"],
    ["a self-registered client", () => open, "projects:read"],
  ])("continues after sign-in for %s", async (_, clientId, scope) => {
    const url = new URL("/api/oauth/authorize", APP);
    for (const [key, value] of Object.entries({
      response_type: "code",
      client_id: clientId(),
      redirect_uri: REDIRECT,
      scope,
      state: "keep me",
      code_challenge: pkceChallenge("v".repeat(43)),
      code_challenge_method: "S256",
    })) url.searchParams.set(key, value);

    const res = await authorize(new NextRequest(url));
    expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
    const saved = res.headers.getSetCookie().find((c) => c.startsWith("egg_return_to="))!;
    expect(saved).toMatch(/HttpOnly/i);

    // Every sign-in method lands on /projects.
    const resumed = page("/projects", `${saved.split(";")[0]}; egg_session=new`);
    expect(resumed.headers.get("location")).toBe(url.toString());
    expect(resumed.headers.getSetCookie().join()).toMatch(/egg_return_to=;/);
  });

  it("never follows a cookie that points anywhere else", () => {
    for (const value of ["https://evil.example/", "//evil.example/", "/account", "/api/oauth/authorize/../../account"]) {
      const res = page("/projects", `egg_return_to=${encodeURIComponent(value)}; egg_session=new`);
      expect(res.headers.get("location")).toBeNull();
    }
  });
});

describe("a self-registered client with a bad request", () => {
  it("gets the error page, not a server error, for a redirect URI it did not register", async () => {
    const url = new URL("/api/oauth/authorize", APP);
    url.searchParams.set("client_id", open);
    url.searchParams.set("redirect_uri", "https://elsewhere.example/callback");
    const res = await authorize(new NextRequest(url));
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get("location")!);
    expect([to.pathname, to.searchParams.get("error")]).toEqual(["/oauth/consent", "invalid_client"]);
  });
});
