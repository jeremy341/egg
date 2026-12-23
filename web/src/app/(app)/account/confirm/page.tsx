import { PageHeader } from "@/components/page-header";
import { Card } from "@/components/settings-ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { requireUser } from "@/server/auth/current";
import { safeNextPath } from "@/server/auth/redirect";

export const metadata = { title: "Confirm it is you" };

const MESSAGES: Record<string, string> = {
  password_invalid: "That password is not right.",
  rate_limited: "Too many attempts. Wait a minute and try again.",
};

/** Type the account's password again before a sensitive step such as the terminal or file changes. */
export default async function ConfirmPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  await requireUser();
  const { next, error } = await searchParams;
  const message = error && Object.hasOwn(MESSAGES, error) ? MESSAGES[error] : error ? "Could not confirm." : null;

  return (
    <div className="mx-auto w-full max-w-2xl space-y-6">
      <PageHeader title="Confirm it is you" description="This step needs a sign-in from the last few minutes." />
      <Card id="confirm-heading" title="Enter your password">
        <form action="/api/auth/confirm-password" method="post" className="space-y-3">
          <input type="hidden" name="next" value={safeNextPath(next)} />
          {message ? <p role="alert" className="text-[13px] text-destructive">{message}</p> : null}
          <div>
            <label htmlFor="confirm-password" className="mb-1.5 block text-[13px] text-muted-foreground">Password</label>
            <Input id="confirm-password" name="password" type="password" autoComplete="current-password" required maxLength={256} />
          </div>
          <Button type="submit">Confirm</Button>
        </form>
      </Card>
    </div>
  );
}
