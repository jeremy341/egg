import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { apiGetInstanceFlags, apiSetInstanceFlag } from "@/server/api-v1-instance-flags";
import { endpointById } from "@/server/api-v1";
import type { Principal } from "@/server/api-tokens";
import { resetConfigForTests } from "@/server/config";
import { LOGIN_ERRORS } from "@/lib/login-errors";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import {
  assertSignupsEnabled,
  getFlag,
  getInstanceFlags,
  instanceUnclaimed,
  setFlag,
} from "@/server/instance-flags";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let adminId: string;
let grantedAdminId: string;
let otherId: string;
const previousAdminId = process.env.SECURITY_REPORT_ADMIN_ID;

function principal(userId: string, scopes: Principal["scopes"]): Principal {
  return { userId, tokenId: "instance-flags-test-token", scopes };
}

beforeAll(async () => {
  ctx = await useFreshDb();
  adminId = (await upsertUser({ id: "instance-flags-admin", name: "Admin", email: null, slackId: null })).id;
  grantedAdminId = (await upsertUser({ id: "instance-flags-granted-admin", name: "Granted", email: null, slackId: null })).id;
  otherId = (await upsertUser({ id: "instance-flags-other", name: "Other", email: null, slackId: null })).id;
  process.env.SECURITY_REPORT_ADMIN_ID = adminId;
});

beforeEach(async () => {
  await ctx.db.delete(schema.instanceAdmins);
  await ctx.db.delete(schema.instanceFlags);
  await ctx.db.delete(schema.auditLog);
});

afterAll(async () => {
  if (previousAdminId === undefined) delete process.env.SECURITY_REPORT_ADMIN_ID;
  else process.env.SECURITY_REPORT_ADMIN_ID = previousAdminId;
  await ctx.cleanup();
});

describe("instance flags", () => {
  it("registers the read and update endpoints", () => {
    expect(endpointById("get_instance_flags")).toMatchObject({
      method: "GET",
      path: "/instance-flags",
      scope: "projects:read",
    });
    expect(endpointById("set_instance_flag")).toMatchObject({
      method: "PUT",
      path: "/instance-flags",
      scope: "projects:write",
    });
  });

  it("returns defaults for unset flags", async () => {
    expect(await getFlag("signups_enabled")).toBe("true");
    expect(await getFlag("servers_enabled")).toBe("true");
    expect(await getFlag("announcement")).toBe("");
    expect(await getInstanceFlags()).toEqual({
      signups_enabled: "true",
      servers_enabled: "true",
      announcement: "",
    });
  });

  it("rejects unknown keys and announcements over 280 characters", async () => {
    await expect(setFlag("unknown", "true", adminId)).rejects.toMatchObject({ status: 400, code: "validation" });
    await expect(setFlag("signups_enabled", "yes", adminId)).rejects.toMatchObject({ status: 400, code: "validation" });
    await expect(setFlag("announcement", "x".repeat(281), adminId)).rejects.toMatchObject({ status: 400, code: "validation" });
  });

  it("requires instance admin access and the API read/write scopes", async () => {
    await expect(apiGetInstanceFlags(principal(otherId, ["projects:read"]))).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
    });
    await expect(apiSetInstanceFlag(principal(otherId, ["projects:write"]), {
      key: "signups_enabled",
      value: "false",
    })).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(apiGetInstanceFlags(principal(adminId, []))).rejects.toMatchObject({ status: 403, code: "forbidden" });

    await expect(apiSetInstanceFlag(principal(adminId, ["projects:write"]), {
      key: "announcement",
      value: "Maintenance tonight",
    })).resolves.toEqual({ flag: { key: "announcement", value: "Maintenance tonight" } });
    await expect(apiGetInstanceFlags(principal(adminId, ["projects:read"]))).resolves.toEqual({
      flags: {
        signups_enabled: "true",
        servers_enabled: "true",
        announcement: "Maintenance tonight",
      },
    });

    const stored = await ctx.db.select().from(schema.instanceFlags)
      .where(eq(schema.instanceFlags.key, "announcement")).get();
    expect(stored).toMatchObject({ value: "Maintenance tonight", updatedBy: adminId });
    const auditRows = await ctx.db.select().from(schema.auditLog);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({ userId: adminId, action: "settings.update", target: "announcement" });
  });

  it("allows an administrator granted in instanceAdmins", async () => {
    await ctx.db.insert(schema.instanceAdmins).values({
      userId: grantedAdminId,
      grantedBy: adminId,
      grantedAt: new Date(),
    });
    await expect(apiSetInstanceFlag(principal(grantedAdminId, ["projects:write"]), {
      key: "servers_enabled",
      value: "false",
    })).resolves.toEqual({ flag: { key: "servers_enabled", value: "false" } });
    await expect(apiGetInstanceFlags(principal(grantedAdminId, ["projects:read"]))).resolves.toMatchObject({
      flags: { servers_enabled: "false" },
    });
  });

  it("blocks signup provisioning when disabled", async () => {
    await setFlag("signups_enabled", "false", adminId);
    await expect(assertSignupsEnabled()).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
      message: "Signups are disabled on this Egg instance.",
    });
  });

  it("blocks a new server connection when disabled", async () => {
    await setFlag("servers_enabled", "false", adminId);
    await expect(createServer(otherId, "valid-nest-user")).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
      message: "New server connections are disabled on this Egg instance.",
    });
  });
});

describe("unclaimed instance and signups", () => {
  function setEnv(name: string, value: string) {
    vi.stubEnv(name, value);
    resetConfigForTests();
  }

  beforeEach(() => {
    setEnv("SECURITY_REPORT_ADMIN_ID", "");
    setEnv("SIGNUP_MODE", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetConfigForTests();
  });

  async function grantAdmin() {
    await ctx.db.insert(schema.instanceAdmins).values({
      userId: grantedAdminId,
      grantedBy: null,
      grantedAt: new Date(),
    });
  }

  it("is unclaimed with no environment administrator and no granted administrator", async () => {
    expect(await instanceUnclaimed()).toBe(true);
  });

  it("is claimed once SECURITY_REPORT_ADMIN_ID is set", async () => {
    setEnv("SECURITY_REPORT_ADMIN_ID", adminId);
    expect(await instanceUnclaimed()).toBe(false);
  });

  it("is claimed once an administrator is granted", async () => {
    await grantAdmin();
    expect(await instanceUnclaimed()).toBe(false);
  });

  it("is open to signups by default", async () => {
    await expect(assertSignupsEnabled()).resolves.toBeUndefined();
  });

  it("refuses signups when SIGNUP_MODE is closed on a claimed instance", async () => {
    setEnv("SECURITY_REPORT_ADMIN_ID", adminId);
    setEnv("SIGNUP_MODE", "closed");
    await expect(assertSignupsEnabled()).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
      message: "Signups are disabled on this Egg instance.",
    });
  });

  it("requires an invite for new accounts when SIGNUP_MODE is invite_only on a claimed instance", async () => {
    setEnv("SECURITY_REPORT_ADMIN_ID", adminId);
    setEnv("SIGNUP_MODE", "invite_only");

    await expect(assertSignupsEnabled()).rejects.toMatchObject({
      status: 403,
      code: "signup_invite_invalid",
      message: LOGIN_ERRORS.signup_invite_invalid,
    });
  });

  it("refuses signups when the signups_enabled flag is false on a claimed instance", async () => {
    setEnv("SECURITY_REPORT_ADMIN_ID", adminId);
    await setFlag("signups_enabled", "false", adminId);
    setEnv("SECURITY_REPORT_ADMIN_ID", "");
    // Grant an administrator so the instance is claimed without the environment account.
    await grantAdmin();
    await expect(assertSignupsEnabled()).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  it("refuses a second account when SIGNUP_MODE is closed on an unclaimed instance", async () => {
    // The test database already has accounts, so this is not the first one.
    setEnv("SIGNUP_MODE", "closed");
    expect(await instanceUnclaimed()).toBe(true);
    await expect(assertSignupsEnabled()).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  it("requires an invite for a second account when invite-only and unclaimed", async () => {
    setEnv("SIGNUP_MODE", "invite_only");
    await expect(assertSignupsEnabled()).rejects.toMatchObject({ status: 403, code: "signup_invite_invalid" });
  });

  it("refuses a second account when signups_enabled is false and the instance is unclaimed", async () => {
    // Set the flag while the environment administrator exists, then leave the instance unclaimed.
    setEnv("SECURITY_REPORT_ADMIN_ID", adminId);
    await setFlag("signups_enabled", "false", adminId);
    setEnv("SECURITY_REPORT_ADMIN_ID", "");
    expect(await instanceUnclaimed()).toBe(true);
    await expect(assertSignupsEnabled()).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  it("lets the very first account in on a restricted, unclaimed instance, so someone can claim it", async () => {
    await ctx.db.delete(schema.users);
    for (const mode of ["closed", "invite_only"]) {
      setEnv("SIGNUP_MODE", mode);
      expect(await instanceUnclaimed()).toBe(true);
      await expect(assertSignupsEnabled()).resolves.toBeUndefined();
    }
  });
});
