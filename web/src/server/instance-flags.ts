import { eq } from "drizzle-orm";
import { audit } from "@/server/audit";
import { instanceAdminId, isInstanceAdmin } from "@/server/admin-identity";
import { config } from "@/server/config";
import { getDb, schema } from "@/server/db";
import { HttpError } from "@/server/http";
import { LOGIN_ERRORS } from "@/lib/login-errors";
import { consumeSignupInvite, type SignupInviteWriter } from "@/server/signup-invites";

export const INSTANCE_FLAG_KEYS = ["signups_enabled", "servers_enabled", "announcement"] as const;
export type InstanceFlagKey = (typeof INSTANCE_FLAG_KEYS)[number];
export type InstanceFlags = Record<InstanceFlagKey, string>;

const DEFAULT_FLAGS: InstanceFlags = {
  signups_enabled: "true",
  servers_enabled: "true",
  announcement: "",
};

function isFlagKey(key: string): key is InstanceFlagKey {
  return (INSTANCE_FLAG_KEYS as readonly string[]).includes(key);
}

function requireFlagKey(key: string): asserts key is InstanceFlagKey {
  if (!isFlagKey(key)) throw new HttpError(400, "Unknown instance flag.", "validation");
}

function validateValue(key: InstanceFlagKey, value: unknown): string {
  if (key === "announcement") {
    if (typeof value !== "string" || Array.from(value).length > 280) {
      throw new HttpError(400, "Announcement must be 280 characters or fewer.", "validation");
    }
    return value;
  }
  if (value !== "true" && value !== "false") {
    throw new HttpError(400, `${key} must be "true" or "false".`, "validation");
  }
  return value;
}

export async function requireInstanceFlagAdmin(userId: string, operation: "read" | "change"): Promise<void> {
  if (await isInstanceAdmin(userId)) return;
  const action = operation === "read" ? "see" : "change";
  throw new HttpError(403, `Only an instance administrator can ${action} instance settings.`, "forbidden");
}

/** Read an instance flag, using its safe default when it has not been set. */
export async function getFlag(key: string): Promise<string> {
  requireFlagKey(key);
  const db = await getDb();
  const row = await db.select({ value: schema.instanceFlags.value })
    .from(schema.instanceFlags)
    .where(eq(schema.instanceFlags.key, key))
    .get();
  return row?.value ?? DEFAULT_FLAGS[key];
}

/** Read every supported flag for the administrator settings view. */
export async function getInstanceFlags(): Promise<InstanceFlags> {
  const db = await getDb();
  const rows = await db.select({ key: schema.instanceFlags.key, value: schema.instanceFlags.value })
    .from(schema.instanceFlags);
  const flags = { ...DEFAULT_FLAGS };
  for (const row of rows) {
    if (isFlagKey(row.key)) flags[row.key] = row.value;
  }
  return flags;
}

/** Save one validated flag and record who changed it. */
export async function setFlag(key: string, value: unknown, adminUserId: string): Promise<{ key: InstanceFlagKey; value: string }> {
  await requireInstanceFlagAdmin(adminUserId, "change");
  requireFlagKey(key);
  const normalizedValue = validateValue(key, value);
  const updatedAt = new Date();
  const db = await getDb();
  await db.insert(schema.instanceFlags).values({
    key,
    value: normalizedValue,
    updatedAt,
    updatedBy: adminUserId,
  }).onConflictDoUpdate({
    target: schema.instanceFlags.key,
    set: { value: normalizedValue, updatedAt, updatedBy: adminUserId },
  });
  await audit(adminUserId, "settings.update", key, { key, value: normalizedValue });
  return { key, value: normalizedValue };
}

/**
 * True while nobody administers this instance: no account named by SECURITY_REPORT_ADMIN_ID and no granted
 * administrator. Such an instance is waiting for its owner to claim it with the setup token.
 */
export async function instanceUnclaimed(): Promise<boolean> {
  if (instanceAdminId()) return false;
  const db = await getDb();
  const any = await db.select({ userId: schema.instanceAdmins.userId }).from(schema.instanceAdmins).limit(1).get();
  return !any;
}

/**
 * Block new account provisioning when closed, or consume an email-matched invite in invite-only mode.
 * The administrator's `signups_enabled` switch also closes it. An unclaimed instance lets its owner create the
 * first account needed to claim it, and only that one while signups are restricted.
 */
export async function assertSignupsEnabled(context?: {
  tx?: SignupInviteWriter;
  email?: string | null;
  inviteToken?: string | null;
  userId?: string;
}): Promise<string | undefined> {
  const mode = config().SIGNUP_MODE;
  const closed = mode === "closed" || (await getFlag("signups_enabled")) === "false";
  if (await instanceUnclaimed()) {
    // Waiting for its owner: open signups stay open, and a restricted instance lets exactly the first
    // account in so that someone can claim it. Nobody else gets in on the strength of "unclaimed".
    if (!closed && mode !== "invite_only") return;
    const db = await getDb();
    const existing = await db.select({ id: schema.users.id }).from(schema.users).limit(1).get();
    if (!existing) return;
  }
  if (closed) {
    throw new HttpError(403, "Signups are disabled on this Egg instance.", "forbidden");
  }
  if (mode !== "invite_only") return;

  const inviteId = context?.tx && context.email && context.inviteToken && context.userId
    ? await consumeSignupInvite(context.tx, context.email, context.inviteToken, context.userId)
    : null;
  if (!inviteId) {
    throw new HttpError(403, LOGIN_ERRORS.signup_invite_invalid, "signup_invite_invalid");
  }
  return inviteId;
}

/** Block new server connections while preserving all existing server actions. */
export async function assertServersEnabled(): Promise<void> {
  if ((await getFlag("servers_enabled")) === "false") {
    throw new HttpError(403, "New server connections are disabled on this Egg instance.", "forbidden");
  }
}
