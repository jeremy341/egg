import { NextResponse } from "next/server";
import { authed, handle, HttpError, notFound } from "@/server/http";
import { listUserClients, revokeClient } from "@/server/oauth";

/** The list exposes client ids and redirect URIs, so never cache it. */
const NO_STORE = { "Cache-Control": "no-store" };

export const GET = handle(async () => {
  const user = await authed();
  return NextResponse.json({ clients: await listUserClients(user.id) }, { headers: NO_STORE });
});

/** Revoking a client also removes its grants and issued tokens. */
export const DELETE = handle(async (req) => {
  const user = await authed();
  const id = new URL(req.url).searchParams.get("id");
  if (!id) throw new HttpError(400, "Give the id of the client to revoke.", "validation");
  if (!(await revokeClient(user.id, id))) throw notFound("OAuth client not found");
  return NextResponse.json({ revoked: true }, { headers: NO_STORE });
});
