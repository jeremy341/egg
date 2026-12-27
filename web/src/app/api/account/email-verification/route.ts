import { z } from "zod";
import { confirmVerificationCode, emailVerificationStatus, sendVerificationCode } from "@/server/auth/email-verification";
import { authed, handle, ok, readJson } from "@/server/http";

const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("send") }),
  z.object({ action: z.literal("confirm"), code: z.string().max(32) }),
]);

/** Whether your own email address is verified, and whether this Egg can mail you a code. */
export const GET = handle(async () => {
  const user = await authed();
  return ok(await emailVerificationStatus(user.id));
});

/** Send a code to your own address, or enter it. The address is never taken from the request. */
export const POST = handle(async (req) => {
  const user = await authed();
  const body = await readJson(req, input);
  if (body.action === "send") await sendVerificationCode(user.id);
  else await confirmVerificationCode(user.id, body.code);
  return ok(await emailVerificationStatus(user.id));
});
