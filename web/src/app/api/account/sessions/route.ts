import { readSessionToken } from "@/server/auth/session-cookie";
import { browserLabel, listSessions, revokeOtherSessions } from "@/server/account";
import { authed, handle, ok } from "@/server/http";

/** List the caller's active browser sessions without returning stored hashes or raw user agents. */
export const GET = handle(async (req) => {
  const user = await authed();
  const sessions = await listSessions(user.id, readSessionToken(req.cookies));
  const response = ok({
    sessions: sessions.map((session) => ({
      handle: session.handle,
      createdAt: session.createdAt.toISOString(),
      lastUsedAt: session.lastUsedAt.toISOString(),
      expiresAt: session.expiresAt.toISOString(),
      browser: browserLabel(session.userAgent),
      current: session.current,
      freshlyAuthenticated: session.freshlyAuthenticated,
    })),
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
});

/** Sign out every browser except this one. */
export const DELETE = handle(async (req) => {
  const user = await authed();
  const count = await revokeOtherSessions(user.id, readSessionToken(req.cookies));
  return ok({ count });
});
