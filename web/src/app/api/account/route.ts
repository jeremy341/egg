import { readJsonLimited } from "@/server/body-limit";
import { NextResponse } from "next/server";
import { REAUTH_WINDOW_MS, isFreshAuth } from "@/server/auth/session";
import { clearSessionCookie, readSessionToken } from "@/server/auth/session-cookie";
import { deleteAccount } from "@/server/account";
import { authed, handle, HttpError } from "@/server/http";

/** Delete the account. The body must carry the user's name as confirmation. */
export const DELETE = handle(async (req) => {
  const user = await authed();
  if (!(await isFreshAuth(readSessionToken(req.cookies), Date.now(), user.id))) {
    throw new HttpError(
      403,
      `Confirm your sign-in first. Deleting your account needs a sign-in in the last ${Math.round(REAUTH_WINDOW_MS / 60_000)} minutes.`,
      "reauth_required"
    );
  }
  const body = (await readJsonLimited(req, { fallback: {} })) as { confirm?: unknown } | null;
  await deleteAccount(user.id, user.name, body?.confirm);
  const res = NextResponse.json({ ok: true });
  clearSessionCookie(res);
  return res;
});
