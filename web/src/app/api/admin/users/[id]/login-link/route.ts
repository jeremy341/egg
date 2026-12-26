import { z } from "zod";
import type { NextRequest } from "next/server";
import { createLoginLink, DEFAULT_LOGIN_LINK_TTL_MS } from "@/server/login-links";
import { isInstanceAdmin } from "@/server/admin-identity";
import { isFreshAuth } from "@/server/auth/session";
import { readSessionToken } from "@/server/auth/session-cookie";
import { config } from "@/server/config";
import { HttpError, authed, handle, ok, readJson } from "@/server/http";
import { enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string }> };

const input = z.object({ minutes: z.number().int().min(1).max(1440).optional() });

/** Mint a one-time sign-in link for an existing account. */
export const POST = handle(async (req: NextRequest, { params }: Ctx) => {
  const actor = await authed();
  enforceRateLimit("adminGrant", actor.id);
  await enforcePersistentRateLimit("adminGrant", actor.id);
  if (!(await isInstanceAdmin(actor.id))) {
    throw new HttpError(403, "Only an instance administrator can create sign-in links.", "forbidden");
  }

  // Minting a sign-in for someone else is as sensitive as granting administrator rights.
  if (!(await isFreshAuth(readSessionToken(req.cookies), Date.now(), actor.id))) {
    throw new HttpError(403, "Sign in again to create a sign-in link.", "reauth_required");
  }
  const body = await readJson(req, input);
  const targetId = (await params).id;
  // An administrator, and the account named in SECURITY_REPORT_ADMIN_ID, can only be reached from the host.
  if (await isInstanceAdmin(targetId)) {
    throw new HttpError(403, "Sign-in links for an administrator can only be made on the host with `pnpm admin login-link`.", "forbidden");
  }
  const token = await createLoginLink(targetId, {
    createdBy: actor.id,
    ttlMs: (body.minutes ?? DEFAULT_LOGIN_LINK_TTL_MS / 60_000) * 60_000,
  });
  const url = new URL("/login/link", config().APP_URL);
  url.searchParams.set("token", token);
  const response = ok({ url: url.toString() }, 201);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
});
