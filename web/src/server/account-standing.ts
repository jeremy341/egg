import { eq } from "drizzle-orm";
import { getDb, schema, type Db } from "@/server/db";
import { HttpError } from "@/server/http";

/** A 15-day grace period follows a ban; afterward, account writes are blocked but reads and exports remain available. */

export const GRACE_PERIOD_MS = 15 * 24 * 60 * 60 * 1000;

export type AccountStanding =
  | { state: "active" }
  | { state: "grace"; graceEndsAt: Date }
  | { state: "blocked"; graceEndsAt: Date };

export type AccountRecord = {
  status: "active" | "suspended";
  suspendedAt: Date | null;
  graceEndsAt: Date | null;
};

/** The moment a ban at `suspendedAt` stops being a grace period. */
export function graceEndFor(suspendedAt: Date): Date {
  return new Date(suspendedAt.getTime() + GRACE_PERIOD_MS);
}

/** A suspended account with no grace-end date is blocked; missing data must not leave writes open. */
export function accountStanding(account: AccountRecord, now: Date): AccountStanding {
  if (account.status !== "suspended") return { state: "active" };
  const graceEndsAt = account.graceEndsAt ?? account.suspendedAt ?? now;
  if (account.graceEndsAt && now.getTime() < account.graceEndsAt.getTime()) {
    return { state: "grace", graceEndsAt };
  }
  return { state: "blocked", graceEndsAt };
}

/** The standing of a stored account. An unknown id has no ban on record, so it is active. */
export async function accountStandingFor(
  userId: string,
  now = new Date(),
  db?: Pick<Db, "select">,
): Promise<AccountStanding> {
  const query = db ?? (await getDb());
  const row = await query
    .select({
      status: schema.users.status,
      suspendedAt: schema.users.suspendedAt,
      graceEndsAt: schema.users.graceEndsAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .get();
  if (!row) return { state: "active" };
  return accountStanding(row, now);
}

const DAY_FORMAT = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });

/** A calendar day in UTC, the same wherever the page is rendered. */
export function formatGraceDay(value: Date): string {
  return DAY_FORMAT.format(value);
}

/** Refuses writes while explaining that reads and exports remain available. */
export function accountBlockedError(graceEndsAt: Date): HttpError {
  return new HttpError(
    403,
    `Your account is suspended, and its grace period ended on ${formatGraceDay(graceEndsAt)}. New projects, deployments, settings changes, security reports and API writes are blocked. You can still view and export your data.`,
    "account_suspended",
  );
}

export type StandingNotice = { tone: "warning" | "error"; title: string; body: string };

export function standingNotice(standing: AccountStanding): StandingNotice | null {
  if (standing.state === "active") return null;
  const date = formatGraceDay(standing.graceEndsAt);
  if (standing.state === "grace") {
    return {
      tone: "warning",
      title: "Your account is suspended",
      body: `Everything keeps working until ${date}. After that, new projects, deployments, settings changes, security reports and API writes are blocked. You can view and export your data at any time.`,
    };
  }
  return {
    tone: "error",
    title: "Your account is suspended",
    body: `The grace period ended on ${date}. New projects, deployments, settings changes, security reports and API writes are blocked. You can still view and export your data.`,
  };
}

/** Call inside the write transaction when one exists. */
export async function assertAccountCanWrite(
  userId: string,
  options: { db?: Pick<Db, "select">; now?: Date } = {},
): Promise<void> {
  const standing = await accountStandingFor(userId, options.now ?? new Date(), options.db);
  if (standing.state === "blocked") throw accountBlockedError(standing.graceEndsAt);
}

/** Exempts reads, recovery/cancellation, external writes, and handlers with their own checks.
 * MCP writes use `callEndpoint`; anonymous security reports do not consult a signed-in identity.
 */
export function accountExemptRequest(path: string, method: string): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return true;
  return /^\/api\/(?:auth(?:\/|$)|admin(?:\/|$)|collect\/|mcp$)/.test(path)
    || (method === "POST" && path === "/api/security-reports")
    || /^\/api\/(?:v1\/)?deployments\/[^/]+\/cancel$/.test(path)
    || path === "/api/deployments/bulk-cancel"
    || (["PATCH", "DELETE"].includes(method) && /^\/api\/cleanup\/[^/]+$/.test(path))
    || (method === "DELETE" && (
      /^\/api\/account\/sessions(?:\/|$)/.test(path)
      || /^\/api\/account\/passkeys\/[^/]+$/.test(path)
      || /^\/api\/tokens\/[^/]+$/.test(path)
      || /^\/api\/(?:v1\/)?projects\/[^/]+\/terminal\/[^/]+$/.test(path)
    ));
}
