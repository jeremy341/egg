import { z } from "zod";
import { sessionViaOidc } from "@/server/auth/session";
import { readSessionToken } from "@/server/auth/session-cookie";
import { authed, handle, ok, readJson } from "@/server/http";
import { setRequireSso, ssoSettings } from "@/server/org-sso";

type Ctx = { params: Promise<{ id: string }> };

/** Whether SSO is required here, and which domains are verified. Any member can read it. */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id } = await params;
  return ok({ sso: await ssoSettings(user.id, id) });
});

/**
 * Turn "require SSO" on or off. Owners only. Turning it on also needs the owner to be signed in through
 * OpenID Connect right now (see org-sso.ts).
 */
export const PUT = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id } = await params;
  const body = await readJson(req, z.object({ requireSso: z.boolean() }).strict());
  const viaOidc = await sessionViaOidc(readSessionToken(req.cookies), user.id);
  await setRequireSso(user.id, id, body.requireSso, { viaOidc });
  return ok({ sso: await ssoSettings(user.id, id) });
});
