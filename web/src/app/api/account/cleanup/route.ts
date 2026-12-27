import { z } from "zod";
import { REAUTH_WINDOW_MS, isFreshAuth } from "@/server/auth/session";
import { readSessionToken } from "@/server/auth/session-cookie";
import { authed, handle, HttpError, ok, readJson } from "@/server/http";
import { getActiveAccountCleanup, requestAccountCleanup } from "@/server/cleanup";

export const GET = handle(async () => {
  const user = await authed();
  return ok({ cleanup: await getActiveAccountCleanup(user.id) });
});
/** Cleanup ends by deleting the account, so it takes the same fresh sign-in as `DELETE /api/account`. */
export const POST = handle(async (req) => {
  const user = await authed();
  if (!(await isFreshAuth(readSessionToken(req.cookies), Date.now(), user.id))) {
    throw new HttpError(
      403,
      `Confirm your sign-in first. Deleting your account needs a sign-in in the last ${Math.round(REAUTH_WINDOW_MS / 60_000)} minutes.`,
      "reauth_required"
    );
  }
  const body = await readJson(req, z.object({ confirm: z.string().max(200) }));
  return ok({ cleanup: await requestAccountCleanup(user.id, user.name, body.confirm) }, 202);
});
