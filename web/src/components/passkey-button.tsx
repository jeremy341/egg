"use client";

import { useState } from "react";
import { confirmWithPasskey, passkeyErrorMessage, signInWithPasskey } from "@/components/passkey-client";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * One press to use a passkey: to sign in, or with `confirmNext` to confirm the signed-in account and go
 * on to that same-site path.
 */
export function PasskeyButton({
  confirmNext,
  variant = "default",
  className,
  children,
}: {
  confirmNext?: string;
  variant?: "default" | "outline";
  className?: string;
  children: React.ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function use() {
    setBusy(true);
    setError(null);
    try {
      const next = confirmNext === undefined ? await signInWithPasskey() : await confirmWithPasskey(confirmNext);
      // The server has checked the path. Leaving the page reloads it with the new session.
      window.location.assign(next);
    } catch (err) {
      setError(passkeyErrorMessage(err, "The passkey did not work. Try again."));
      setBusy(false);
    }
  }

  return (
    <div className={cn(className)}>
      <Button
        type="button"
        size="lg"
        variant={variant}
        className="w-full"
        disabled={busy}
        loading={busy}
        onClick={() => void use()}
      >
        {busy ? "Waiting for your device…" : children}
      </Button>
      {error ? (
        <Alert tone="error" role="alert" className="mt-3">
          {error}
        </Alert>
      ) : null}
    </div>
  );
}
