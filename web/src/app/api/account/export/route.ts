import { audit } from "@/server/audit";
import { REAUTH_WINDOW_MS, SESSION_COOKIE, isFreshAuth } from "@/server/auth/session";
import { buildAccountExport, streamAccountExport } from "@/server/account-export";
import { loadAccountExportInput } from "@/server/account-export-data";
import { authed, handle, HttpError } from "@/server/http";
import { enforceExportRate } from "@/server/export-csv-data";

export const dynamic = "force-dynamic";

/** Stream the signed-in user's safe personal data as one versioned JSON document. */
export const GET = handle(async (req) => {
  const user = await authed();
  enforceExportRate(user.id);
  if (!(await isFreshAuth(req.cookies.get(SESSION_COOKIE)?.value, Date.now(), user.id))) {
    throw new HttpError(
      403,
      `Confirm your sign-in first. Downloading your data needs a sign-in in the last ${Math.round(REAUTH_WINDOW_MS / 60_000)} minutes.`,
      "reauth_required"
    );
  }

  await audit(user.id, "account.export");
  const document = buildAccountExport(await loadAccountExportInput(user.id));
  return new Response(streamAccountExport(document), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": 'attachment; filename="egg-account-data.json"',
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
});
