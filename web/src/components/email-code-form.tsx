"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { api } from "@/components/api";
import { Turnstile } from "@/components/turnstile";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const labelClass = "mb-1.5 block text-[13px] text-muted-foreground";

/**
 * "Email me a code": type an address, then the six digits that arrive there. On the sign-in page a good
 * code starts a session and opens `next`. On the confirmation page (`emailLocked`) the address is the
 * account's own and the code confirms the same sign-in again.
 */
export function EmailCodeForm({
  next = "/projects",
  email: initialEmail = "",
  emailLocked = false,
  turnstileSiteKey,
}: {
  next?: string;
  email?: string;
  emailLocked?: boolean;
  /** Set when bot protection is on: asking for a code then needs a Turnstile token. */
  turnstileSiteKey?: string;
}) {
  const ids = useId();
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState(initialEmail);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const awaitingCheck = Boolean(turnstileSiteKey) && !token;
  const botCheck = turnstileSiteKey ? (
    <Turnstile siteKey={turnstileSiteKey} onToken={setToken} attempt={attempt} />
  ) : null;

  async function sendCode() {
    setBusy(true);
    setError(null);
    try {
      const sent = await api<{ message: string }>("/api/auth/email-code/request", {
        body: { email, ...(token ? { "cf-turnstile-response": token } : {}) },
      });
      setNotice(sent.message);
      setStep("code");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send a code.");
    } finally {
      // The token is spent whether or not the request worked.
      setAttempt((n) => n + 1);
      setBusy(false);
    }
  }

  async function checkCode() {
    setBusy(true);
    setError(null);
    try {
      const done = await api<{ next: string }>("/api/auth/email-code/verify", { body: { email, code, next } });
      // The server has checked `next` is a same-site path. Leaving the page reloads it with the new session.
      window.location.assign(done.next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "That code did not work.");
      setBusy(false);
    }
  }

  if (step === "email") {
    return (
      <form
        key="email"
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void sendCode();
        }}
      >
        <div>
          <label htmlFor={`${ids}-email`} className={labelClass}>Email</label>
          <Input
            id={`${ids}-email`}
            type="email"
            autoComplete="email"
            required
            maxLength={320}
            readOnly={emailLocked}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>
        {error ? <Alert tone="error" role="alert">{error}</Alert> : null}
        {botCheck}
        <Button type="submit" size="lg" className="w-full" disabled={busy || awaitingCheck} loading={busy}>
          {busy ? "Sending…" : "Email me a code"}
        </Button>
        <p className="text-[13px] text-muted-foreground">
          The code works once and expires in 10 minutes. If an account can sign in with this address, it arrives there.
        </p>
        {emailLocked ? null : (
          <p className="text-[13px] text-muted-foreground">
            <Link href="/login" className="link">Back to sign in</Link>
          </p>
        )}
      </form>
    );
  }

  return (
    <form
      key="code"
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        void checkCode();
      }}
    >
      {notice ? <Alert tone="success" role="status">{notice}</Alert> : null}
      <div>
        <label htmlFor={`${ids}-code`} className={labelClass}>Six-digit code</label>
        <Input
          id={`${ids}-code`}
          inputMode="numeric"
          autoComplete="one-time-code"
          required
          maxLength={8}
          pattern="[0-9 ]{6,8}"
          value={code}
          onChange={(event) => setCode(event.target.value)}
        />
      </div>
      {error ? <Alert tone="error" role="alert">{error}</Alert> : null}
      <Button type="submit" size="lg" className="w-full" disabled={busy} loading={busy}>
        {busy ? "Checking…" : emailLocked ? "Confirm" : "Sign in"}
      </Button>
      {botCheck}
      <p className="text-[13px] text-muted-foreground">
        <button
          type="button"
          className="link disabled:opacity-50"
          disabled={busy || awaitingCheck}
          onClick={() => {
            setCode("");
            void sendCode();
          }}
        >
          Send a new code
        </button>
        {emailLocked ? null : (
          <>
            {" · "}
            <button
              type="button"
              className="link"
              disabled={busy}
              onClick={() => {
                setCode("");
                setError(null);
                setNotice(null);
                setStep("email");
              }}
            >
              Use a different address
            </button>
          </>
        )}
      </p>
    </form>
  );
}
