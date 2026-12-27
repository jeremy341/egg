import { z } from "zod";
import { requireFreshAdminRequest } from "@/server/admin-request";
import { audit } from "@/server/audit";
import { authed, handle, HttpError, ok, readJson } from "@/server/http";
import { enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";
import { getSmtpSettings, sendMail, SmtpSendError, type SmtpErrorCode } from "@/server/smtp";

const input = z.object({ to: z.string().trim().email().max(320) }).strict();

/** One message for every way of not reaching a mail server, so the answer does not say which ports are open. */
const UNREACHABLE = "Egg could not talk to a mail server at that host and port. Check the host, port and TLS setting.";

const MESSAGES: Partial<Record<SmtpErrorCode, string>> = {
  smtp_configuration_invalid: "The saved password cannot be read. Enter it again and save.",
  smtp_auth_failed: "The mail server refused the username or password.",
  smtp_tls_required: "The mail server offers no TLS, so Egg will not send the password. Turn on TLS or remove the username.",
  smtp_rejected: "The mail server refused the message. Check the from address and the recipient.",
};

/** Send a test message with the saved settings only: the request cannot name a host. */
export const POST = handle(async (req) => {
  const user = await authed();
  enforceRateLimit("adminGrant", user.id);
  await enforcePersistentRateLimit("adminGrant", user.id);
  await requireFreshAdminRequest(req, user.id);
  const { to } = await readJson(req, input);
  const settings = await getSmtpSettings();
  if (!settings) throw new HttpError(400, "Save the mail server first.", "smtp_not_configured");
  try {
    await sendMail(settings, to, "Egg test email", "This is a test email from your Egg instance. Mail delivery works.\n");
  } catch (err) {
    if (!(err instanceof SmtpSendError)) throw err;
    await audit(user.id, "smtp.test", "smtp", { sent: false }, { level: "instance" });
    throw new HttpError(400, MESSAGES[err.code] ?? UNREACHABLE, "smtp_test_failed");
  }
  await audit(user.id, "smtp.test", "smtp", { sent: true }, { level: "instance" });
  return ok({ sent: true });
});
