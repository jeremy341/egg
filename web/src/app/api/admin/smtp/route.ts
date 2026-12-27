import { z } from "zod";
import { requireAdminRequest, requireFreshAdminRequest } from "@/server/admin-request";
import { authed, handle, ok, readJson } from "@/server/http";
import { mailConfigured } from "@/server/mail";
import { enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";
import { getSmtpSettings, saveSmtpSettings } from "@/server/smtp";

/** The mail server for this instance. The saved password is never sent back. */

// The service validates the body itself, so the route only needs to read it.
const anything = z.unknown();

export const GET = handle(async () => {
  const user = await authed();
  await requireAdminRequest(user.id);
  const res = ok({ settings: await getSmtpSettings(), mailService: mailConfigured() });
  res.headers.set("Cache-Control", "private, no-store");
  return res;
});

export const PUT = handle(async (req) => {
  const user = await authed();
  enforceRateLimit("adminGrant", user.id);
  await enforcePersistentRateLimit("adminGrant", user.id);
  await requireFreshAdminRequest(req, user.id);
  const res = ok({ settings: await saveSmtpSettings(await readJson(req, anything), user.id) });
  res.headers.set("Cache-Control", "private, no-store");
  return res;
});
