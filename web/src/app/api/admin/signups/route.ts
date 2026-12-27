import { z } from "zod";
import { requireAdminRequest, requireFreshAdminRequest } from "@/server/admin-request";
import { config } from "@/server/config";
import { authed, handle, ok, readJson } from "@/server/http";
import { getFlag, setFlag } from "@/server/instance-flags";
import { enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";

/** The sign-ups switch, beside the SIGNUP_MODE setting that can override it. */

const input = z.object({ open: z.boolean() }).strict();

async function state() {
  const res = ok({ mode: config().SIGNUP_MODE, switchOpen: (await getFlag("signups_enabled")) !== "false" });
  res.headers.set("Cache-Control", "private, no-store");
  return res;
}

export const GET = handle(async () => {
  const user = await authed();
  await requireAdminRequest(user.id);
  return state();
});

export const PUT = handle(async (req) => {
  const user = await authed();
  enforceRateLimit("adminGrant", user.id);
  await enforcePersistentRateLimit("adminGrant", user.id);
  await requireFreshAdminRequest(req, user.id);
  const { open } = await readJson(req, input);
  await setFlag("signups_enabled", String(open), user.id);
  return state();
});
