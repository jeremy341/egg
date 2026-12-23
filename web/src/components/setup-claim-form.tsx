"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/components/api";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** Enter the setup token to become the first administrator of a new instance. */
export function SetupClaimForm() {
  const id = useId();
  const router = useRouter();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("/api/setup/claim", { body: { token } });
      router.push("/admin");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not claim the instance.");
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      {error ? <Alert tone="error" role="alert">{error}</Alert> : null}
      <div>
        <label htmlFor={id} className="mb-1.5 block text-[13px] text-muted-foreground">Setup token</label>
        <Input id={id} value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" spellCheck={false} required maxLength={200} />
      </div>
      <Button type="submit" disabled={busy || token.trim().length === 0}>
        {busy ? "Claiming…" : "Claim this instance"}
      </Button>
    </form>
  );
}
