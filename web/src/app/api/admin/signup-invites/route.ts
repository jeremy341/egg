import type { NextRequest } from "next/server";
import { z } from "zod";
import { requireFreshAdminRequest } from "@/server/admin-request";
import { authed, handle, ok, readJson } from "@/server/http";
import { createSignupInvite, listSignupInvites } from "@/server/signup-invites";
import { enforceRateLimit } from "@/server/rate-limit";

const createInput = z.object({
  email: z.string().max(320),
  days: z.number().int().min(1).max(365).optional(),
});

export const GET = handle(async () => {
  const user = await authed();
  const res = ok(await listSignupInvites(user.id));
  res.headers.set("Cache-Control", "private, no-store");
  return res;
});

export const POST = handle(async (req: NextRequest) => {
  const user = await authed();
  enforceRateLimit("adminGrant", user.id);
  await requireFreshAdminRequest(req, user.id);
  const body = await readJson(req, createInput);
  return ok(await createSignupInvite(user.id, body), 201);
});
