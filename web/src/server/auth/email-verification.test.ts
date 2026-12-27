import { spawnSync } from "node:child_process";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  VERIFICATION_MAX_WRONG_GUESSES,
  VERIFICATION_TTL_MS,
  confirmVerificationCode,
  sendVerificationCode,
} from "@/server/auth/email-verification";
import { emailAccountUserId } from "@/server/auth/email-code";
import { provisionUser } from "@/server/auth/provision-user";
import { upsertUser } from "@/server/auth/session";
import { newId } from "@/server/crypto";
import { schema } from "@/server/db";
import { acceptInvitation, createInvitation } from "@/server/invitations";
import { setMailSenderForTests, type MailMessage } from "@/server/mail";
import { createOrganization } from "@/server/organizations";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let sent: MailMessage[] = [];

beforeAll(async () => {
  ctx = await useFreshDb();
});
afterAll(async () => {
  await ctx.cleanup();
});
beforeEach(async () => {
  sent = [];
  setMailSenderForTests(async (m) => {
    sent.push(m);
  });
  rateLimiter().clear();
  await ctx.db.delete(schema.rateLimitHits);
  await ctx.db.delete(schema.invitations);
  await ctx.db.delete(schema.orgMembers);
  await ctx.db.delete(schema.organizations);
  await ctx.db.delete(schema.users);
});
afterEach(() => setMailSenderForTests(null));

async function account(email: string, verified = false) {
  const id = newId();
  await ctx.db.insert(schema.users).values({ id, hackClubId: `pw:${id}`, name: "T", email, emailVerified: verified, createdAt: new Date() });
  return id;
}
const row = (id: string) => ctx.db.select().from(schema.users).where(eq(schema.users.id, id)).get();
const lastCode = () => /code is (\d{8})/.exec(sent.at(-1)!.text)![1];
const wrong = (code: string) => (code === "00000000" ? "11111111" : "00000000");

describe("verifying an address", () => {
  it("mails the account's own address, stores only a digest, and verifies once", async () => {
    const id = await account("a@example.test");
    await sendVerificationCode(id);
    expect(sent.at(-1)!.to).toBe("a@example.test");
    const code = lastCode();
    expect(JSON.stringify(await ctx.db.select().from(schema.emailVerificationCodes))).not.toContain(code);
    await confirmVerificationCode(id, code);
    expect(await row(id)).toMatchObject({ emailVerified: true, emailProven: "a@example.test" });
    expect(await ctx.db.select().from(schema.emailVerificationCodes)).toHaveLength(0);
    await expect(confirmVerificationCode(id, code)).rejects.toMatchObject({ code: "code_invalid" });
  });

  it("refuses an expired code, another account's code, and a code for a former address", async () => {
    const a = await account("a@example.test");
    const b = await account("b@example.test");
    await sendVerificationCode(a, Date.now() - VERIFICATION_TTL_MS - 1000);
    await expect(confirmVerificationCode(a, lastCode())).rejects.toMatchObject({ code: "code_invalid" });
    await sendVerificationCode(a);
    await expect(confirmVerificationCode(b, lastCode())).rejects.toMatchObject({ code: "code_invalid" });
    await ctx.db.update(schema.users).set({ email: "new@example.test" }).where(eq(schema.users.id, a));
    await expect(confirmVerificationCode(a, lastCode())).rejects.toMatchObject({ code: "code_invalid" });
    expect((await row(a))!.emailVerified).toBe(false);
  });

  it("burns the code after too many wrong guesses, even parallel ones", async () => {
    const id = await account("a@example.test");
    await sendVerificationCode(id);
    const code = lastCode();
    const results = await Promise.allSettled(
      Array.from({ length: VERIFICATION_MAX_WRONG_GUESSES }, () => confirmVerificationCode(id, wrong(code)))
    );
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    await expect(confirmVerificationCode(id, code)).rejects.toMatchObject({ code: "code_invalid" });
  });

  it("limits sends for an address, even after the account is remade", async () => {
    const first = await account("a@example.test");
    for (let i = 0; i < 5; i++) await sendVerificationCode(first);
    await expect(sendVerificationCode(first)).rejects.toMatchObject({ status: 429 });
    await ctx.db.delete(schema.users);
    rateLimiter().clear();
    await expect(sendVerificationCode(await account("a@example.test"))).rejects.toMatchObject({ status: 429 });
    expect(sent).toHaveLength(5);
  });

  it("says so when there is no mail, and verifies nothing", async () => {
    setMailSenderForTests(null);
    const id = await account("a@example.test");
    await expect(sendVerificationCode(id)).rejects.toMatchObject({ code: "mail_unavailable" });
    expect((await row(id))!.emailVerified).toBe(false);
  });
});

describe("a squatter and the address's owner", () => {
  it("lets no unverified account accept the invitation, and lets it through only after the code", async () => {
    const owner = await account("boss@example.test", true);
    const orgId = (await createOrganization(owner, "Acme", new Date())).id;
    setMailSenderForTests(null);
    const inv = await createInvitation(owner, orgId, { email: "sam@example.test", role: "member" });
    if (inv.delivery !== "link") throw new Error("expected a link");
    const token = inv.link.split("/invite/")[1];
    const squatter = await account("sam@example.test");
    // Holding the link, which an admin can copy by hand, is not proof of the mailbox.
    await expect(acceptInvitation(squatter, token)).rejects.toMatchObject({ code: "email_unverified" });

    // The owner signs in by email code: a separate account, which the squatter does not share.
    const real = await emailAccountUserId("sam@example.test");
    expect(real).not.toBe(squatter);
    // Even with a correct code (the owner was talked into reading it out), one address verifies one account.
    setMailSenderForTests(async (m) => {
      sent.push(m);
    });
    await sendVerificationCode(squatter);
    await expect(confirmVerificationCode(squatter, lastCode())).rejects.toMatchObject({ code: "email_in_use" });
    await expect(acceptInvitation(squatter, token)).rejects.toMatchObject({ code: "email_unverified" });
    await expect(acceptInvitation(real, token)).resolves.toMatchObject({ orgId });
  });

  it("after verifying, an email code for the address is refused rather than merged or duplicated", async () => {
    const id = await account("sam@example.test");
    await sendVerificationCode(id);
    await confirmVerificationCode(id, lastCode());
    await expect(emailAccountUserId("sam@example.test")).rejects.toMatchObject({ code: "email_in_use" });
  });
});

describe("provider refreshes", () => {
  for (const [name, refresh] of [["upsertUser", upsertUser], ["provisionUser", provisionUser]] as const) {
    it(`${name} keeps a proof for the same address and drops it for another`, async () => {
      const profile = { id: "oidc:x", name: "X", slackId: null, emailVerified: false };
      const { id } = await refresh({ ...profile, email: "x@example.test" });
      await sendVerificationCode(id);
      await confirmVerificationCode(id, lastCode());
      await refresh({ ...profile, email: "X@example.test" });
      expect(await row(id)).toMatchObject({ emailVerified: true, emailProven: "x@example.test" });
      await refresh({ ...profile, email: "victim@example.test" });
      expect(await row(id)).toMatchObject({ emailVerified: false, emailProven: null });
      await refresh({ ...profile, email: "x@example.test" });
      expect((await row(id))!.emailVerified).toBe(false);
    });
  }
});

describe("egg-admin verify-email", () => {
  it("marks an address verified, and refuses a second account for it", { timeout: 120_000 }, async () => {
    const id = await account("a@example.test");
    const other = await account("a@example.test");
    const run = (target: string) =>
      spawnSync(process.execPath, [path.resolve("scripts/egg-admin.mjs"), "--db", process.env.DATABASE_URL!.slice(5), "verify-email", target], { encoding: "utf8" });
    expect(run(id).status).toBe(0);
    expect(await row(id)).toMatchObject({ emailVerified: true, emailProven: "a@example.test" });
    const refused = run(other);
    expect(refused.status).toBe(1);
    expect((await row(other))!.emailVerified).toBe(false);
  });
});
