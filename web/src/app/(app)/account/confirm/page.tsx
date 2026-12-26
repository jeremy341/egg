import { PageHeader } from "@/components/page-header";
import { Card } from "@/components/settings-ui";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { requireUser } from "@/server/auth/current";
import { emailCodeAvailable } from "@/server/auth/email-code";
import { hasPasskey, passkeysAvailable } from "@/server/auth/passkey";
import { passwordCredential } from "@/server/auth/password-signin";
import { reauthMethod } from "@/server/auth/reauth";
import { safeNextPath } from "@/server/auth/redirect";
import { config } from "@/server/config";
import { EmailCodeForm } from "@/components/email-code-form";
import { PasskeyButton } from "@/components/passkey-button";

export const metadata = { title: "Confirm it is you" };

const MESSAGES: Record<string, string> = {
  password_invalid: "That password is not right.",
  rate_limited: "Too many attempts. Wait a minute and try again.",
};

/** Confirm with a code sent to the account's own address, for accounts made with an email code. */
function EmailCodeConfirm({ email, next }: { email: string; next: string }) {
  return (
    <Card id="confirm-code-heading" title="Email me a code">
      <EmailCodeForm next={next} email={email} emailLocked turnstileSiteKey={config().TURNSTILE_SITE_KEY} />
    </Card>
  );
}

/** Confirm with a passkey, or the account's own method, before a sensitive step. */
// Reads the signed-in user or request data: render per request, never prerender.
export const instant = false;

export default async function ConfirmPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  const user = await requireUser();
  const { next: rawNext, error } = await searchParams;
  const next = safeNextPath(rawNext);
  const message = error && Object.hasOwn(MESSAGES, error) ? MESSAGES[error] : error ? "Could not confirm." : null;
  const localOwner = user.hackClubId.startsWith("local:");
  const emailAccount = user.hackClubId.startsWith("em:");
  const method = await reauthMethod(user);
  const withPasskey = passkeysAvailable() && (await hasPasskey(user.id));
  // The code and password forms are for accounts that confirm here; others go to their provider.
  const onPage = method === "page";
  // An email-code account without a password confirms only by code; one with a password is offered both.
  const byCode = onPage && emailAccount && Boolean(user.email) && (await emailCodeAvailable());
  const withPassword = onPage && (!emailAccount || (await passwordCredential(user.id)) !== undefined);
  const provider =
    method === "hackclub" ? "Hack Club"
    : method === "oidc" ? config().AUTH_OIDC_NAME
    : method === "dev" ? "development sign-in"
    : null;

  return (
    <div className="mx-auto w-full max-w-2xl space-y-6">
      <PageHeader title="Confirm it is you" description="This step needs a sign-in from the last few minutes." />
      {withPasskey ? (
        <Card id="confirm-passkey-heading" title="Use a passkey">
          <PasskeyButton confirmNext={next}>Confirm with a passkey</PasskeyButton>
        </Card>
      ) : null}
      {provider ? (
        <Card id="confirm-provider-heading" title="Sign in again">
          <a
            href={`/api/auth/reauth?method=account&next=${encodeURIComponent(next)}`}
            className={buttonVariants({ variant: "outline", size: "lg" })}
          >
            Continue with {provider}
          </a>
        </Card>
      ) : null}
      {byCode ? <EmailCodeConfirm email={user.email ?? ""} next={next} /> : null}
      {withPassword ? (
      <Card id="confirm-heading" title={localOwner ? "Enter your local password" : "Enter your password"}>
        <form action="/api/auth/confirm-password" method="post" className="space-y-3">
          <input type="hidden" name="next" value={next} />
          {message ? <p role="alert" className="text-[13px] text-destructive">{message}</p> : null}
          <div>
            <label htmlFor="confirm-password" className="mb-1.5 block text-[13px] text-muted-foreground">{localOwner ? "Local password" : "Password"}</label>
            <Input id="confirm-password" name="password" type="password" autoComplete="current-password" required maxLength={256} />
          </div>
          <Button type="submit">Confirm</Button>
        </form>
      </Card>
      ) : null}
      {!withPasskey && !provider && !byCode && !withPassword ? (
        <p className="text-[13px] text-muted-foreground">
          {emailAccount
            ? "Sign-in by email code is not set up on this installation, so there is nothing to confirm with."
            : "The way this account signs in is not set up on this installation, so there is nothing to confirm with."}
        </p>
      ) : null}
    </div>
  );
}
