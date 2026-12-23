import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { authed } from "@/server/http";
import type { SessionUser } from "@/server/auth/session";
import { upsertUser } from "@/server/auth/session";
import { resetConfigForTests } from "@/server/config";
import { schema } from "@/server/db";
import { rateLimiter } from "@/server/rate-limit";
import { useFreshDb } from "@/server/test/db";
import { auditCsvField, auditExportChunks } from "@/server/audit-export";
import { GET } from "@/app/api/admin/audit/export/route";

vi.mock("@/server/http", async (original) => ({
  ...(await original<typeof import("@/server/http")>()),
  authed: vi.fn(),
}));

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let admin: SessionUser;
beforeAll(async () => { ctx = await useFreshDb(); });
afterAll(async () => { await ctx.cleanup(); });

beforeEach(async () => {
  vi.stubEnv("APP_URL", "https://egg.example.com");
  vi.stubEnv("APP_SECRET", "s".repeat(32));
  resetConfigForTests();
  rateLimiter().clear();
  await ctx.db.delete(schema.auditLog);
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.users);
  admin = await upsertUser({ id: "audit-export-admin", name: "Admin", email: null, slackId: null });
  await ctx.db.insert(schema.instanceAdmins).values({ userId: admin.id, grantedBy: admin.id, grantedAt: new Date() });
  vi.mocked(authed).mockReset().mockResolvedValue(admin);
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

function request(query = "") {
  return new NextRequest(`https://egg.example.com/api/admin/audit/export${query}`, { headers: { origin: "https://egg.example.com" } });
}

async function insertAudit(over: Partial<typeof schema.auditLog.$inferInsert> = {}) {
  await ctx.db.insert(schema.auditLog).values({
    userId: admin.id,
    action: "account.session_revoke",
    target: null,
    meta: null,
    level: "instance",
    orgId: null,
    at: new Date("2026-12-01T10:00:00.000Z"),
    ...over,
  });
}

describe("admin audit export", () => {
  it("refuses an authenticated non-administrator", async () => {
    vi.mocked(authed).mockResolvedValue({ id: "ordinary-user", name: "User", email: null, hackClubId: "user" });
    expect((await GET(request(), undefined)).status).toBe(403);
  });

  it("quotes CSV fields, prevents formula cells and removes sensitive detail keys", async () => {
    await insertAudit({
      userId: "=1+1",
      action: "=2+2",
      target: 'target, "quoted"\nsecond line',
      meta: JSON.stringify({ safe: "kept", accessToken: "token-secret", nested: { privateKey: "key-secret", ok: "yes" }, password: "pass-secret" }),
    });
    const response = await GET(request("?format=csv"), undefined);
    const csv = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain("attachment");
    expect(csv).toContain("time,actor id,action,label,target,level,detail JSON");
    expect(csv).toContain("'=1+1");
    expect(csv).toContain("'=2+2");
    expect(csv).toContain('"target, ""quoted""\nsecond line"');
    expect(csv).toContain('"{""safe"":""kept"",""nested"":{""ok"":""yes""}}"');
    expect(csv).not.toContain("token-secret");
    expect(csv).not.toContain("key-secret");
    expect(csv).not.toContain("pass-secret");
    expect(csv).not.toContain("accessToken");
    expect(csv).not.toContain("privateKey");
    expect(csv).not.toContain("password");
  });

  it("prefixes every spreadsheet formula starter with a single quote", () => {
    for (const prefix of ["=", "+", "-", "@", "\t", "\r"]) {
      const expected = prefix === "\r" ? `"'${prefix}value"` : `'${prefix}value`;
      expect(auditCsvField(`${prefix}value`)).toBe(expected);
    }
  });

  it("applies inclusive time filters and the action filter to NDJSON", async () => {
    await insertAudit({ action: "auth.reauth", at: new Date("2026-12-01T10:00:00.000Z") });
    await insertAudit({ action: "auth.reauth", at: new Date("2026-12-02T10:00:00.000Z") });
    await insertAudit({ action: "account.session_revoke", at: new Date("2026-12-02T10:00:00.000Z") });
    const response = await GET(request("?format=ndjson&from=2026-12-02T10:00:00.000Z&to=2026-12-02T10:00:00.000Z&action=auth.reauth"), undefined);
    const lines = (await response.text()).trim().split("\n");

    expect(response.status).toBe(200);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ action: "auth.reauth", time: "2026-12-02T10:00:00.000Z" });
  });

  it("marks an export that reaches its row cap", async () => {
    const at = new Date("2026-12-01T10:00:00.000Z");
    await insertAudit({ action: "a", at });
    await insertAudit({ action: "b", at });
    await insertAudit({ action: "c", at });
    await insertAudit({ action: "d", at });
    const chunks: Uint8Array[] = [];
    for await (const chunk of auditExportChunks("ndjson", {}, { pageSize: 2, maxRows: 3 })) chunks.push(chunk);
    const output = new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
    const lines = output.trim().split("\n");

    expect(lines).toHaveLength(4);
    expect(lines.slice(0, 3).map((line) => JSON.parse(line).action)).toHaveLength(3);
    expect(JSON.parse(lines[3])).toEqual({ type: "truncation", truncated: true, maxRows: 3 });
  });
});
