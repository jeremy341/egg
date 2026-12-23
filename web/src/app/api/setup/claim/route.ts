import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { claimInstance } from "@/server/setup-claim";
import { authed, handle, readJson } from "@/server/http";
import { clientIp, enforceRateLimit } from "@/server/rate-limit";

const input = z.object({ token: z.string().max(200) });

/** Become the first administrator of an instance that has none, with the setup token. */
export const POST = handle(async (req: NextRequest) => {
  const user = await authed();
  // Guessing the token is the only attack here, so keep it slow per account and per address.
  enforceRateLimit("signIn", `setup-claim:${user.id}`);
  const ip = clientIp(req.headers);
  if (ip) enforceRateLimit("signIn", `setup-claim-ip:${ip}`);
  const body = await readJson(req, input);
  await claimInstance(user.id, body.token);
  return NextResponse.json({ claimed: true });
});
