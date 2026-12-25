import { NextResponse, type NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import {
  SESSION_COOKIE,
  createSession,
  sessionCookieOptions,
} from "@/server/auth/session";
import type { SessionUser } from "@/server/auth/session";
import { provisionUser } from "@/server/auth/provision-user";
import { SIGNUP_INVITE_COOKIE } from "@/server/signup-invites";
import { config, localModeEnabled } from "@/server/config";
import { HttpError, handle } from "@/server/http";
import { clientIp, enforcePersistentRateLimit, enforceRateLimit } from "@/server/rate-limit";
import { readTextLimited } from "@/server/body-limit";
import { matchesLocalSecret } from "@/server/auth/local-secret";
import { removeAllPasskeys } from "@/server/auth/passkey";
import { createLocalCredential, localCredential, replaceLocalCredential } from "@/server/auth/local-credential";
import { hashLocalPassword, localPasswordProblem, verifyLocalPassword } from "@/server/auth/local-password";
import { revokeOtherSessions } from "@/server/account";
import { revokeAllApiAccess } from "@/server/api-tokens";
import { deleteSession } from "@/server/auth/session";
import { getDb, schema } from "@/server/db";
import { assertSignupsEnabled } from "@/server/instance-flags";
import { emitSecurityEvent } from "@/server/security-events";

const LOCAL_OWNER_ID = "local:owner";

function signInError(c: ReturnType<typeof config>, code: string) {
  const url = new URL("/login", c.APP_URL);
  url.searchParams.set("error", code);
  return NextResponse.redirect(url, 303);
}

/** The host is client-controlled, so network access still requires the setup secret. */
export const POST = handle(async (req: NextRequest) => {
  if (!localModeEnabled()) throw new HttpError(404, "Not found", "not_found");
  const db = await getDb();
  const localOwner = await db.select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.hackClubId, LOCAL_OWNER_ID))
    .get();
  if (!localOwner) await assertSignupsEnabled();
  const c = config();
  const ip = clientIp(req.headers);
  // Route handlers do not expose the socket address. With no trusted proxy,
  // use a shared bucket so requests still face a bounded scrypt workload.
  const rateKey = ip ?? "local-mode:unknown-client";
  enforceRateLimit("signIn", rateKey);
  await enforcePersistentRateLimit("signIn", rateKey);
  const form = new URLSearchParams(await readTextLimited(req, 2048));
  const flow = form.get("flow") ?? "login";
  const current = await localCredential();
  let verifiedHash: string | null = null;
  let owner: SessionUser | null = null;
  if (flow === "setup" || flow === "reset") {
    const recoveryKey = form.get("recoveryKey") ?? "";
    if (!c.LOCAL_MODE_SECRET || !matchesLocalSecret(c.LOCAL_MODE_SECRET, recoveryKey, c.APP_SECRET)) {
      return signInError(c, "local_recovery");
    }
    const newPassword = form.get("newPassword") ?? "";
    const confirmation = form.get("confirmPassword") ?? "";
    const problem = localPasswordProblem(newPassword);
    if (problem) return signInError(c, "local_password_invalid");
    if (newPassword !== confirmation) return signInError(c, "local_password_mismatch");

    const passwordHash = await hashLocalPassword(newPassword);
    if (flow === "setup") {
      if (current) return signInError(c, "local_password_conflict");
      const inserted = await createLocalCredential(passwordHash);
      if (!inserted) {
        const winner = await localCredential();
        if (!winner || !(await verifyLocalPassword(newPassword, winner.passwordHash))) {
          return signInError(c, "local_password_conflict");
        }
        verifiedHash = winner.passwordHash;
      } else {
        verifiedHash = passwordHash;
      }
    } else {
      if (!current) return signInError(c, "local_password_conflict");
      if (!(await replaceLocalCredential(current.passwordHash, passwordHash))) {
        return signInError(c, "local_password_conflict");
      }
      owner = await provisionUser(
        { id: LOCAL_OWNER_ID, name: "Owner", email: null, slackId: null },
        req.cookies.get(SIGNUP_INVITE_COOKIE)?.value,
      );
      await removeAllPasskeys(owner.id);
      await revokeOtherSessions(owner.id, undefined);
      await revokeAllApiAccess(owner.id);
      verifiedHash = passwordHash;
    }
  } else if (flow === "login") {
    const password = form.get("password") ?? "";
    if (!current || !(await verifyLocalPassword(password, current.passwordHash))) {
      emitSecurityEvent({ type: "signin.failed" });
      return signInError(c, "local_password");
    }
    verifiedHash = current.passwordHash;
  } else {
    return signInError(c, "local_password_conflict");
  }
  const user = owner ?? await provisionUser(
    { id: LOCAL_OWNER_ID, name: "Owner", email: null, slackId: null },
    req.cookies.get(SIGNUP_INVITE_COOKIE)?.value,
  );
  // The session this browser already has ends only once the sign-in is certain,
  // so a raced sign-in that fails never loses it.
  const oldToken = req.cookies.get(SESSION_COOKIE)?.value;
  const session = await createSession(user.id, req.headers.get("user-agent"));
  if (verifiedHash) {
    const latest = await localCredential();
    if (latest?.passwordHash !== verifiedHash) {
      await deleteSession(session.token);
      emitSecurityEvent({ type: "signin.failed" });
      return signInError(c, "local_password");
    }
  }
  await deleteSession(oldToken);
  emitSecurityEvent({ type: "signin.succeeded", userId: user.id });
  const res = NextResponse.redirect(new URL("/projects", c.APP_URL), 303);
  res.cookies.set(SESSION_COOKIE, session.token, sessionCookieOptions(session.expiresAt));
  return res;
});
