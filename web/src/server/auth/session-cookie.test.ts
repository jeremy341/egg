import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { proxy } from "@/proxy";
import { createSession, upsertUser, userForSessionToken } from "@/server/auth/session";
import { readSessionToken, sessionCookieName, setSessionCookie } from "@/server/auth/session-cookie";
import { resetConfigForTests } from "@/server/config";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
const jar = (cookies: Record<string, string>) => new NextRequest("https://egg.example/projects", {
  headers: { cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ") },
}).cookies;

beforeAll(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "cookie-user", name: "Sam", email: null, slackId: null })).id;
  vi.stubEnv("APP_URL", "https://egg.example");
  resetConfigForTests();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  resetConfigForTests();
  await ctx.cleanup();
});

describe("the session cookie over HTTPS", () => {
  it("is __Host- prefixed, and drops the plain name", async () => {
    const res = NextResponse.json({});
    setSessionCookie(res, await createSession(userId));
    expect(sessionCookieName()).toBe("__Host-egg_session");
    expect(res.cookies.get("__Host-egg_session")).toMatchObject({ secure: true, path: "/" });
    expect(res.cookies.get("egg_session")?.value).toBe("");
  });

  it("refuses a new token planted under the plain name", async () => {
    const { token } = await createSession(userId);
    expect(readSessionToken(jar({ egg_session: token }))).toBeUndefined();
    expect(readSessionToken(jar({ "__Host-egg_session": token, egg_session: "planted" }))).toBe(token);
    expect(await userForSessionToken(token)).toMatchObject({ id: userId });
    const page = proxy(new NextRequest("https://egg.example/account", { headers: { cookie: `egg_session=${token}` } }));
    expect(page.headers.get("location")).toContain("/login");
  });

  it("keeps a sign-in made before the change", () => {
    expect(readSessionToken(jar({ egg_session: "oldTokenWithoutPrefix" }))).toBe("oldTokenWithoutPrefix");
  });
});
