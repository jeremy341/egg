import { z } from "zod";
import { authed, handle, ok, readJson } from "@/server/http";
import { acceptInvitation } from "@/server/invitations";

/** Keep invitation tokens in the request body so they stay out of access logs. */
export const POST = handle(async (req) => {
  const user = await authed();
  const body = await readJson(req, z.object({ token: z.string().min(16).max(200) }));
  return ok(await acceptInvitation(user.id, body.token));
});
