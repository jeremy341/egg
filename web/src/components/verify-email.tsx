"use client";

import { useEffect, useId, useState } from "react";
import { api } from "@/components/api";
import { Label } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { EmailVerificationStatus } from "@/server/auth/email-verification";

const URL = "/api/account/email-verification";

/** Send a code to the account's own address and enter it. Used on Account and where an invitation is refused. */
export function VerifyEmail({ onVerified }: { onVerified?: () => void }) {
  const id = useId();
  const [status, setStatus] = useState<EmailVerificationStatus | null>(null);
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api<EmailVerificationStatus>(URL)
      .then((d) => { if (live) setStatus(d); })
      .catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : "Your email address could not be checked."); });
    return () => { live = false; };
  }, []);

  async function post(body: { action: "send" } | { action: "confirm"; code: string }) {
    setBusy(true);
    setError(null);
    try {
      const next = await api<EmailVerificationStatus>(URL, { body });
      setStatus(next);
      if (body.action === "send") {
        setSent(true);
        setCode("");
      } else if (next.verified) {
        onVerified?.();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const failure = error ? <Alert tone="error" role="alert">{error}</Alert> : null;
  if (!status) return failure ?? <p className="text-label text-muted-foreground">Checking your email address…</p>;
  if (!status.email) return <p className="text-muted-foreground">Your account does not share an email address.</p>;
  if (status.verified) return <Alert tone="success" role="status">{status.email} is verified.</Alert>;
  if (!status.mailAvailable) {
    return (
      <Alert tone="note">
        {status.email} is not verified, and this Egg has no mail set up to send a code. Ask whoever runs it to run{" "}
        <code className="break-all">pnpm run admin -- verify-email {status.email}</code> on the server.
      </Alert>
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-muted-foreground">
        {sent
          ? `We sent an 8-digit code to ${status.email}. It works for 10 minutes.`
          : `${status.email} is not verified. We can send a code there to check that it is yours.`}
      </p>
      {sent ? (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void post({ action: "confirm", code });
          }}
        >
          <div>
            <Label htmlFor={id}>Code</Label>
            <Input id={id} inputMode="numeric" autoComplete="one-time-code" maxLength={16} value={code} onChange={(event) => setCode(event.target.value)} />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy || !code.trim()}>Verify</Button>
            <Button type="button" variant="outline" disabled={busy} onClick={() => void post({ action: "send" })}>Send a new code</Button>
          </div>
        </form>
      ) : (
        <Button type="button" variant="outline" disabled={busy} onClick={() => void post({ action: "send" })}>Send code</Button>
      )}
      {failure}
    </div>
  );
}
