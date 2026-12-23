import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { claimInstance } from "@/server/setup-claim";
import { authed, handle, readJson } from "@/server/http";
import { clientIp, enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";

const input = z.object({ token: z.string().max(200) });

/** Become the first administrator of an instance that has none, with the setup token. */
export const POST = handle(async (req: NextRequest) => {
  const user = await authed();
  // Guessing the token is the only attack here, so keep it slow per account and per address.
  const userKey = `setup-claim:${user.id}`;
  enforceRateLimit("signIn", userKey);
  await enforcePersistentRateLimit("signIn", userKey);
  const ip = clientIp(req.headers);
  if (ip) {
    const ipKey = `setup-claim-ip:${ip}`;
    enforceRateLimit("signIn", ipKey);
    await enforcePersistentRateLimit("signIn", ipKey);
  }
  const body = await readJson(req, input);
  await claimInstance(user.id, body.token);
  return NextResponse.json({ claimed: true });
});
