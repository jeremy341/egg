import { PageHeader } from "@/components/page-header";
import { Card } from "@/components/settings-ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { requireUser } from "@/server/auth/current";
import { emailCodeAvailable } from "@/server/auth/email-code";
import { passwordCredential } from "@/server/auth/password-signin";
import { safeNextPath } from "@/server/auth/redirect";
import { EmailCodeForm } from "@/components/email-code-form";

export const metadata = { title: "Confirm it is you" };

const MESSAGES: Record<string, string> = {
  password_invalid: "That password is not right.",
  rate_limited: "Too many attempts. Wait a minute and try again.",
};

/** Confirm with a code sent to the account's own address, for accounts made with an email code. */
function EmailCodeConfirm({ email, next }: { email: string; next: string }) {
  return (
    <Card id="confirm-code-heading" title="Email me a code">
      <EmailCodeForm next={next} email={email} emailLocked />
    </Card>
  );
}

/** Type the account or local owner's password again before a sensitive step. */
// Reads the signed-in user or request data: render per request, never prerender.
export const instant = false;

export default async function ConfirmPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  const user = await requireUser();
  const { next, error } = await searchParams;
  const message = error && Object.hasOwn(MESSAGES, error) ? MESSAGES[error] : error ? "Could not confirm." : null;
  const localOwner = user.hackClubId.startsWith("local:");
  const emailAccount = user.hackClubId.startsWith("em:");
  // An email-code account without a password confirms only by code; one with a password is offered both.
  const byCode = emailAccount && Boolean(user.email) && (await emailCodeAvailable());
  const withPassword = !emailAccount || (await passwordCredential(user.id)) !== undefined;

  return (
    <div className="mx-auto w-full max-w-2xl space-y-6">
      <PageHeader title="Confirm it is you" description="This step needs a sign-in from the last few minutes." />
      {byCode ? <EmailCodeConfirm email={user.email ?? ""} next={safeNextPath(next)} /> : null}
      {withPassword ? (
      <Card id="confirm-heading" title={localOwner ? "Enter your local password" : "Enter your password"}>
        <form action="/api/auth/confirm-password" method="post" className="space-y-3">
          <input type="hidden" name="next" value={safeNextPath(next)} />
          {message ? <p role="alert" className="text-[13px] text-destructive">{message}</p> : null}
          <div>
            <label htmlFor="confirm-password" className="mb-1.5 block text-[13px] text-muted-foreground">{localOwner ? "Local password" : "Password"}</label>
            <Input id="confirm-password" name="password" type="password" autoComplete="current-password" required maxLength={256} />
          </div>
          <Button type="submit">Confirm</Button>
        </form>
      </Card>
      ) : null}
      {!byCode && !withPassword ? (
        <p className="text-[13px] text-muted-foreground">Sign-in by email code is not set up on this installation, so there is nothing to confirm with.</p>
      ) : null}
    </div>
  );
}
