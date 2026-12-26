"use client";

import { useEffect, useId, useState } from "react";
import { api } from "@/components/api";
import { Card } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { EventEmailPrefs } from "@/server/notification-emails";

const URL = "/api/account/notification-emails";
const CHOICES = [
  { key: "alerts", label: "Alerts", hint: "A project is down, a resource is high or a scheduled job failed." },
  { key: "deployments", label: "Deployments", hint: "A deploy finished or regressed." },
] as const;

/** Which events are emailed to you, for the projects you own. */
export function EventEmailsCard() {
  const id = useId();
  const [prefs, setPrefs] = useState<EventEmailPrefs | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api<EventEmailPrefs>(URL)
      .then((d) => { if (live) { setPrefs(d); setLoadError(null); } })
      .catch((e: unknown) => { if (live) setLoadError(e instanceof Error ? e.message : "Your email choices could not be loaded."); });
    return () => { live = false; };
  }, [version]);

  async function change(key: keyof EventEmailPrefs, value: boolean) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      setPrefs(await api<EventEmailPrefs>(URL, { method: "PUT", body: { [key]: value } }));
      setNote("Saved.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      id="event-emails-heading"
      title="Event emails"
      description="Email about projects you own, sent to your verified address. Nothing is sent if your address is not verified or this Egg has no mail set up. Sign-in codes, invitations and security notices are always sent."
    >
      {loadError ? (
        <Alert tone="error" role="alert" action={<Button variant="outline" size="sm" onClick={() => setVersion((n) => n + 1)}>Try again</Button>}>
          {loadError}
        </Alert>
      ) : prefs === null ? (
        <p className="text-label text-muted-foreground">Loading your choices…</p>
      ) : (
        <ul className="hairline-y overflow-hidden rounded-md shadow-border-base">
          {CHOICES.map((c) => (
            <li key={c.key}>
              <label htmlFor={`${id}-${c.key}`} className="flex min-h-10 items-start gap-3 px-3 py-2.5">
                <input
                  id={`${id}-${c.key}`}
                  type="checkbox"
                  className="mt-0.5 size-4 shrink-0"
                  checked={prefs[c.key]}
                  disabled={busy}
                  onChange={(e) => void change(c.key, e.target.checked)}
                />
                <span>
                  <span className="block font-medium">{c.label}</span>
                  <span className="block text-label text-muted-foreground">{c.hint}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {error ? <Alert tone="error" role="alert" className="mt-3">{error}</Alert> : null}
      <p role="status" className="mt-2 text-label text-muted-foreground empty:mt-0">{note}</p>
    </Card>
  );
}
