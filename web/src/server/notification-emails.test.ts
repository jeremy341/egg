import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createApiToken, type Scope } from "@/server/api-tokens";
import { schema } from "@/server/db";
import { upsertUser } from "@/server/auth/session";
import { setMailSenderForTests, type MailMessage } from "@/server/mail";
import {
  eventEmailPrefsInput,
  getEventEmailPrefs,
  sendEventEmailsForProject,
  setEventEmailPrefs,
} from "@/server/notification-emails";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";
import { eq } from "drizzle-orm";

// The token path is the only way into the endpoint here; sign-in is replaced so it is never consulted.
vi.mock("@/server/auth/current", () => ({
  getCurrentUser: vi.fn(),
  requireUser: vi.fn(),
}));

import { GET as getPrefsRoute, PUT as setPrefsRoute } from "@/app/api/v1/me/notification-emails/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let owner: Awaited<ReturnType<typeof upsertUser>>;
let other: Awaited<ReturnType<typeof upsertUser>>;
let projectId: string;
const sent: MailMessage[] = [];
const MESSAGE = { title: "Shop is not answering", detail: "No reply for 5 minutes.", link: "https://egg.example.test/projects/shop" };

beforeAll(async () => {
  ctx = await useFreshDb();
  owner = await upsertUser({ id: "mail-owner", name: "Owner", email: null, slackId: null });
  other = await upsertUser({ id: "mail-other", name: "Other", email: null, slackId: null });
  await ctx.db.update(schema.users).set({ email: "owner@example.test", emailVerified: true }).where(eq(schema.users.id, owner.id));
  await ctx.db.update(schema.users).set({ email: "other@example.test", emailVerified: true }).where(eq(schema.users.id, other.id));
  const server = await createServer(owner.id, "mail-nest");
  const project = await createProject(owner.id, {
    serverId: server.id,
    name: "Shop",
    repoUrl: "https://github.com/example/shop",
    runtime: "node",
    port: 4321,
  });
  projectId = project.id;
  setMailSenderForTests(async (message) => {
    sent.push(message);
  });
});
afterAll(async () => {
  setMailSenderForTests(null);
  await ctx.cleanup();
});

beforeEach(async () => {
  sent.length = 0;
  await ctx.db.delete(schema.userEventEmails);
  await ctx.db.delete(schema.apiTokens);
  rateLimiter().clear();
});

const mint = async (userId: string, scopes: Scope[]) =>
  (await createApiToken(userId, { name: "t", scopes, expiresInDays: 7 })).secret;

const req = (method: string, secret: string, body?: unknown) =>
  new NextRequest("http://localhost:3000/api/v1/me/notification-emails", {
    method,
    headers: {
      authorization: `Bearer ${secret}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

describe("event email choices", () => {
  it("starts with every kind off, so nothing changes for an account that never chose", async () => {
    expect(await getEventEmailPrefs(owner.id)).toEqual({ alerts: false, deployments: false });
    await sendEventEmailsForProject(projectId, "alerts", MESSAGE);
    await sendEventEmailsForProject(projectId, "deployments", MESSAGE);
    expect(sent).toHaveLength(0);
  });

  it("refuses any key that is not an event kind, so security and invitation mail cannot be switched off", () => {
    expect(eventEmailPrefsInput.safeParse({ security: false }).success).toBe(false);
    expect(eventEmailPrefsInput.safeParse({ invitations: false }).success).toBe(false);
    expect(eventEmailPrefsInput.safeParse({ alerts: true, signIn: true }).success).toBe(false);
    expect(eventEmailPrefsInput.safeParse({}).success).toBe(false);
    expect(eventEmailPrefsInput.safeParse({ alerts: true }).success).toBe(true);
  });

  it("changes only the kinds sent and returns every choice", async () => {
    await setEventEmailPrefs(owner.id, { alerts: true });
    expect(await setEventEmailPrefs(owner.id, { deployments: true })).toEqual({ alerts: true, deployments: true });
    expect(await setEventEmailPrefs(owner.id, { alerts: false })).toEqual({ alerts: false, deployments: true });
  });

  it("emails the owner the chosen kind only, at a verified address", async () => {
    await setEventEmailPrefs(owner.id, { alerts: true });
    await sendEventEmailsForProject(projectId, "deployments", MESSAGE);
    expect(sent).toHaveLength(0);
    await sendEventEmailsForProject(projectId, "alerts", MESSAGE);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("owner@example.test");
    expect(sent[0].subject).toBe(MESSAGE.title);
    expect(sent[0].text).toContain(MESSAGE.link);
  });

  it("never mails an unverified address, even when the kind is chosen", async () => {
    await ctx.db.update(schema.users).set({ emailVerified: false }).where(eq(schema.users.id, owner.id));
    try {
      await setEventEmailPrefs(owner.id, { alerts: true });
      await sendEventEmailsForProject(projectId, "alerts", MESSAGE);
      expect(sent).toHaveLength(0);
    } finally {
      await ctx.db.update(schema.users).set({ emailVerified: true }).where(eq(schema.users.id, owner.id));
    }
  });

  it("uses only the owner's choices: another person's opt-in sends nothing", async () => {
    await setEventEmailPrefs(other.id, { alerts: true });
    await sendEventEmailsForProject(projectId, "alerts", MESSAGE);
    expect(sent).toHaveLength(0);
  });

  it("reads and changes the choices through the API, and refuses a security key there", async () => {
    const secret = await mint(owner.id, ["notifications:read", "notifications:write"]);
    const put = await setPrefsRoute(req("PUT", secret, { alerts: true }), { params: Promise.resolve({}) });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ alerts: true, deployments: false });

    const refused = await setPrefsRoute(req("PUT", secret, { security: false }), { params: Promise.resolve({}) });
    expect(refused.status).toBe(400);
    expect(await getEventEmailPrefs(owner.id)).toEqual({ alerts: true, deployments: false });

    const read = await getPrefsRoute(req("GET", secret), { params: Promise.resolve({}) });
    expect(await read.json()).toEqual({ alerts: true, deployments: false });
  });
});
