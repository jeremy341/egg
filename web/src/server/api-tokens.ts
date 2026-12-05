import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { audit } from "@/server/audit";
import { newId, randomToken, sha256Hex } from "@/server/crypto";
import { getDb, schema } from "@/server/db";
import { HttpError, notFound } from "@/server/http";
import { hasScope, type McpScope } from "@/server/oauth";
import { terminals } from "@/server/terminal";

/**
 * Personal access tokens for the public API and AI agents.
 *
 * A token is a bearer secret shown once. Only its SHA-256 is stored. Each token
 * has a short list of scopes and an expiry. Tokens can NOT create other tokens,
 * and they can never reach leftover removal, the permission switches, or account,
 * session and token management: those stay with a signed-in browser on purpose.
 * Terminal, file-change and saved-job execution scopes are short-lived:
 * they last 7 days at most (see `SHORT_LIVED_SCOPES`). Terminal and file
 * changes also need the owner's matching per-server switch.
 */

export const SCOPES = [
  "projects:read",
  "projects:write",
  "deployments:read",
  "deployments:write",
  "jobs:read",
  "jobs:write",
  "logs:read",
  "env:read",
  "env:write",
  "domains:read",
  "domains:write",
  "notifications:read",
  "notifications:write",
  "alerts:read",
  "alerts:write",
  "analytics:read",
  "activity:read",
  "resources:read",
  "container:read",
  "files:read",
  "files:write",
  "terminal:use",
  "webhooks:read",
  "webhooks:write",
] as const;
export type Scope = (typeof SCOPES)[number];

export const SCOPE_LABEL: Record<Scope, string> = {
  "projects:read": "Read projects, their settings and status page",
  "projects:write": "Create, change and delete projects, including build and start commands",
  "deployments:read": "Read deployments, build output and whether a deploy hook is set",
  "deployments:write": "Deploy, redeploy, cancel and roll back, and replace or revoke the deploy hook",
  "logs:read": "Read runtime logs",
  "jobs:read": "Read scheduled jobs, their timer state, recent output and run history",
  "jobs:write": "Create, change, run and delete saved jobs (expires within 7 days)",
  "env:read": "Read environment variable names, targets and secret flags; values are available only for variables explicitly marked non-secret",
  "env:write": "Set and remove environment variables",
  "domains:read": "Read domains",
  "domains:write": "Add, check and remove domains",
  "notifications:read": "Read notification settings and send a test message",
  "notifications:write": "Create and route notification destinations (Discord, Slack, webhooks)",
  "alerts:read": "Read alert settings and history",
  "alerts:write": "Create, change and delete custom alert rules",
  "analytics:read": "Read visitor analytics and client error groups",
  "activity:read": "Read your activity log",
  "resources:read": "Read CPU, memory and disk, now and over time",
  "container:read": "List servers and see what is on the container (read only)",
  "files:read": "List and read files in a project's folder on the container",
  "files:write": "Create, change, rename and delete files in a project's shared/ folder (never the live release)",
  "terminal:use": "Open and use a shell on the container. Commands run for real",
  "webhooks:read": "Read your webhooks and their recent deliveries (never their secrets)",
  "webhooks:write": "Create, change, delete and test webhooks, and replace a webhook secret",
};

/**
 * Permissions that can run commands on the container or change files. A token
 * holding one lives at most `SHORT_LIVED_MAX_DAYS` days, enforced on create/edit.
 * Terminal and file changes also need the owner's matching per-server switch;
 * jobs:write only manages named saved jobs and starts their saved commands;
 * it does not provide an ad-hoc command endpoint.
 */
export const SHORT_LIVED_SCOPES: readonly Scope[] = ["terminal:use", "files:write", "jobs:write"];
export const SHORT_LIVED_MAX_DAYS = 7;

export const SHORT_LIVED_NOTE = "A token with the terminal or file change permission, or saved-job run permission, expires in " + SHORT_LIVED_MAX_DAYS + " days at most.";

export const holdsShortLivedScope = (scopes: readonly string[]) =>
  scopes.some((s) => (SHORT_LIVED_SCOPES as readonly string[]).includes(s));

export const TOKEN_PREFIX = "egg_";
const MAX_TOKENS_PER_USER = 25;
const DAY = 86_400_000;

export const createTokenInput = z.object({
  name: z.string().trim().min(1, "Give the token a name.").max(60),
  scopes: z.array(z.enum(SCOPES)).min(1, "Pick at least one permission.").max(SCOPES.length),
  projectIds: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  /** Days until it expires. Left out, it is 90 days, or 7 for a token that holds a container scope. */
  expiresInDays: z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(365)]).optional(),
});

/**
 * Edit a token. Every field is optional but at least one must be sent, and
 * unknown keys are refused so a typo cannot silently do nothing. The secret,
 * its hash and the prefix can never be edited.
 */
export const updateTokenInput = z
  .object({
    name: createTokenInput.shape.name,
    scopes: createTokenInput.shape.scopes,
    /** Days from now, not from creation, so it can extend or shorten the life. */
    expiresInDays: z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(365)]),
  })
  .partial()
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "Send at least one field to change." });

export type TokenRow = typeof schema.apiTokens.$inferSelect;

export type TokenSummary = {
  id: string;
  name: string;
  prefix: string;
  scopes: Scope[];
  projectIds: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  revokedAt: string | null;
  active: boolean;
};

export function summarize(row: TokenRow, now = Date.now()): TokenSummary {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: parseScopes(row.scopes),
    projectIds: parseProjectIds(row.projectIds),
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    expiresAt: row.expiresAt.toISOString(),
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    active: !row.revokedAt && row.expiresAt.getTime() > now,
  };
}

function parseScopes(raw: string): Scope[] {
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? list.filter((s): s is Scope => (SCOPES as readonly string[]).includes(s as string)) : [];
  } catch {
    return [];
  }
}

function parseProjectIds(raw: string): string[] {
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list)
      ? [...new Set(list.filter((id): id is string => typeof id === "string" && id.length > 0))]
      : [];
  } catch {
    return [];
  }
}

/** Create a token. Returns the raw secret once; it cannot be shown again. */
export async function createApiToken(userId: string, raw: unknown, now = new Date()) {
  const input = createTokenInput.parse(raw);
  const db = await getDb();

  const secret = `${TOKEN_PREFIX}${randomToken(32)}`;
  const id = newId();

  // The count and the insert share one transaction: SQLite lets one writer in at a
  // time, so two tokens created together cannot both slip past the cap.
  const row = await db.transaction(async (tx) => {
    const existing = await tx
      .select({ revokedAt: schema.apiTokens.revokedAt, expiresAt: schema.apiTokens.expiresAt })
      .from(schema.apiTokens)
      .where(eq(schema.apiTokens.userId, userId));
    const active = existing.filter((t) => !t.revokedAt && t.expiresAt.getTime() > now.getTime());
    if (active.length >= MAX_TOKENS_PER_USER) {
      throw new HttpError(400, `You can have up to ${MAX_TOKENS_PER_USER} active tokens. Revoke one first.`, "limit");
    }

    const projectIds = [...new Set(input.projectIds ?? [])];
    if (projectIds.length > 0) {
      const ownedProjects = await tx
        .select({ id: schema.projects.id })
        .from(schema.projects)
        .where(and(eq(schema.projects.userId, userId), inArray(schema.projects.id, projectIds)));
      if (ownedProjects.length !== projectIds.length) {
        throw new HttpError(400, "Every selected project must belong to your account.", "validation");
      }
    }

    const short = holdsShortLivedScope(input.scopes);
    const days = input.expiresInDays ?? (short ? SHORT_LIVED_MAX_DAYS : 90);
    if (short && days > SHORT_LIVED_MAX_DAYS) {
      throw new HttpError(400, `${SHORT_LIVED_NOTE} Pick 7 days, or remove that permission.`, "short_lived");
    }

    const row = {
      id,
      userId,
      name: input.name,
      prefix: secret.slice(0, TOKEN_PREFIX.length + 6),
      hash: sha256Hex(secret),
      scopes: JSON.stringify([...new Set(input.scopes)]),
      projectIds: JSON.stringify(projectIds),
      createdAt: now,
      lastUsedAt: null,
      expiresAt: new Date(now.getTime() + days * DAY),
      revokedAt: null,
    };
    await tx.insert(schema.apiTokens).values(row);
    return row;
  });
  await audit(userId, "token.create", id, { name: input.name, scopes: input.scopes.join(", ") });
  return { token: summarize(row, now.getTime()), secret };
}

export async function listApiTokens(userId: string): Promise<TokenSummary[]> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(schema.apiTokens)
    .where(eq(schema.apiTokens.userId, userId))
    .orderBy(desc(schema.apiTokens.createdAt));
  return rows.map((r) => summarize(r));
}

/** Revoke one of the user's tokens. Revoking is immediate and cannot be undone. */
export async function revokeApiToken(userId: string, tokenId: string, now = new Date()) {
  const db = await getDb();
  const gone = await db
    .update(schema.apiTokens)
    .set({ revokedAt: now })
    .where(and(eq(schema.apiTokens.id, tokenId), eq(schema.apiTokens.userId, userId), isNull(schema.apiTokens.revokedAt)))
    .returning({ id: schema.apiTokens.id });
  if (gone.length === 0) throw notFound("Token not found");
  await terminals().closeAllForToken(userId, tokenId, "signed-out");
  await audit(userId, "token.revoke", tokenId);
}

/**
 * Rename a token, change its scopes or move its expiry. A revoked token is
 * final (409); someone else's or an unknown token is a 404. The change is live
 * on the next request, because `principalFor` reads the row every time.
 */
export async function updateApiToken(userId: string, tokenId: string, raw: unknown, now = new Date()) {
  const input = updateTokenInput.parse(raw);
  const db = await getDb();

  const owned = and(eq(schema.apiTokens.id, tokenId), eq(schema.apiTokens.userId, userId));
  const current = await db.select().from(schema.apiTokens).where(owned).get();
  if (!current) throw notFound("Token not found");
  if (current.revokedAt) throw new HttpError(409, "This token is revoked and cannot be edited.", "revoked");

  const patch: Partial<Pick<TokenRow, "name" | "scopes" | "expiresAt">> = {};
  const meta: Record<string, string> = {};
  const changed: string[] = [];
  if (input.name !== undefined && input.name !== current.name) {
    patch.name = input.name;
    meta.name = input.name;
    changed.push("name");
  }
  if (input.scopes !== undefined) {
    const next = [...new Set(input.scopes)];
    if (JSON.stringify(next) !== JSON.stringify(parseScopes(current.scopes))) {
      patch.scopes = JSON.stringify(next);
      meta.scopes = next.join(", ");
      changed.push("scopes");
    }
  }
  if (input.expiresInDays !== undefined) {
    patch.expiresAt = new Date(now.getTime() + input.expiresInDays * DAY);
    meta.expiresInDays = String(input.expiresInDays);
    changed.push("expiry");
  }
  if (changed.length === 0) return summarize(current, now.getTime());

  // The cap holds for what the token will be, not for what was sent: adding a container
  // scope to a long-lived token, or lengthening a short-lived one, are both refused.
  const nextScopes = patch.scopes !== undefined ? parseScopes(patch.scopes) : parseScopes(current.scopes);
  const nextExpiry = patch.expiresAt ?? current.expiresAt;
  if (holdsShortLivedScope(nextScopes) && nextExpiry.getTime() > now.getTime() + SHORT_LIVED_MAX_DAYS * DAY) {
    throw new HttpError(
      400,
      `${SHORT_LIVED_NOTE} Set the expiry to 7 days in the same change, or remove that permission.`,
      "short_lived"
    );
  }

  // Guard on "not revoked" again so a revoke that lands mid-edit wins.
  const rows = await db
    .update(schema.apiTokens)
    .set(patch)
    .where(and(owned, isNull(schema.apiTokens.revokedAt)))
    .returning();
  if (rows.length === 0) throw new HttpError(409, "This token is revoked and cannot be edited.", "revoked");
  await audit(userId, "token.update", tokenId, { fields: changed.join(", "), ...meta });
  return summarize(rows[0], now.getTime());
}

export type Principal = { userId: string; tokenId: string; scopes: Scope[]; projectIds?: string[] };

/**
 * Map an OAuth token's hierarchical MCP scopes onto the API scopes the rest of
 * this file checks. The levels are cumulative and never widen a token:
 *
 * - `mcp:read`    - every read-only scope, nothing that changes state;
 * - `mcp:deploy`  - reads plus ordinary write scopes (projects, deployments,
 *                   env, domains, webhooks), but no shell and no file changes;
 * - `mcp:exec`    - everything, including `terminal:use` and `files:write`.
 *
 * The two container scopes are the ones the API already treats as dangerous
 * (see `SHORT_LIVED_SCOPES`), so only the strongest OAuth level carries them.
 */
const READ_API_SCOPES: readonly Scope[] = SCOPES.filter((s) => s.endsWith(":read"));
const DEPLOY_API_SCOPES: readonly Scope[] = SCOPES.filter(
  (s) => s.endsWith(":write") && s !== "files:write"
);
const EXEC_API_SCOPES: readonly Scope[] = ["terminal:use", "files:write"];

export function apiScopesForMcpScopes(held: readonly McpScope[]): Scope[] {
  const out = new Set<Scope>();
  if (hasScope(held, "mcp:read")) for (const s of READ_API_SCOPES) out.add(s);
  if (hasScope(held, "mcp:deploy")) for (const s of DEPLOY_API_SCOPES) out.add(s);
  if (hasScope(held, "mcp:exec")) for (const s of EXEC_API_SCOPES) out.add(s);
  return [...out];
}

/** Read the bearer token from a request. Returns null when there is none. */
export function bearerFrom(req: Request): string | null {
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1] : null;
}

/**
 * Who a bearer token belongs to, and what it may do. Expired, revoked and
 * unknown tokens all return null, so callers cannot tell them apart.
 * `lastUsedAt` is updated at most once an hour per token.
 */
export async function principalFor(secret: string | null, now = new Date()): Promise<Principal | null> {
  if (!secret || !secret.startsWith(TOKEN_PREFIX)) return null;
  const db = await getDb();
  const row = await db
    .select()
    .from(schema.apiTokens)
    .where(eq(schema.apiTokens.hash, sha256Hex(secret)))
    .get();
  if (!row || row.revokedAt || row.expiresAt.getTime() <= now.getTime()) return null;
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > 3_600_000) {
    await db.update(schema.apiTokens).set({ lastUsedAt: now }).where(eq(schema.apiTokens.id, row.id));
  }
  return {
    userId: row.userId,
    tokenId: row.id,
    scopes: parseScopes(row.scopes),
    projectIds: parseProjectIds(row.projectIds),
  };
}

/** Throw 403 unless the principal holds the scope. */
export function requireScope(p: Principal, scope: Scope): void {
  if (!p.scopes.includes(scope)) {
    throw new HttpError(403, `This token does not have the ${scope} permission.`, "forbidden");
  }
}
