"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { afterConfirm } from "@/components/after-confirm";
import { api } from "@/components/api";
import { CopyField } from "@/components/copy-field";
import { Card } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useServerValue } from "@/components/kept-page-state";

/** Turn analytics on or off and show the line to paste into the site. */
export function AnalyticsSetup({
  projectId,
  initialSnippet,
}: {
  projectId: string;
  /** The script tag when analytics is on, otherwise null. */
  initialSnippet: string | null;
}) {
  const router = useRouter();
  const [snippet, setSnippet] = useServerValue(initialSnippet);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function turnOn() {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ snippet: string }>(`/api/projects/${projectId}/analytics`, {
        method: "POST",
        body: {},
      });
      setSnippet(res.snippet);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not turn analytics on");
    } finally {
      setBusy(false);
    }
  }

  /** Throws on failure, so the confirm dialog can show why. */
  async function turnOff() {
    setError(null);
    await api(`/api/projects/${projectId}/analytics`, { method: "DELETE" });
    afterConfirm(() => {
      setSnippet(null);
      router.refresh();
    }, "analytics-on");
  }

  return (
    <Card
      id="analytics-setup"
      title={snippet ? "Tracking snippet" : "Count visits"}
      description={
        snippet
          ? "Paste this into the head of every page you want counted, then redeploy."
          : "Nest does not share its web server logs, so visits are counted by a small script on your own site."
      }
    >
      {snippet ? (
        <div className="motion-enter">
          <CopyField value={snippet} label="Analytics snippet" />
        </div>
      ) : null}
      <ul className="mt-4 list-disc space-y-1 pl-5 text-label text-muted-foreground marker:text-subtle-foreground">
        <li>By default it records no route details; set a safe <code>data-egg-path</code> template on the page to include one. Referrers, clicks, time on page, funnels, speed, events, the live view and retention are separate switches, off until you turn them on.</li>
        <li>No cookies, and no IP address or browser details are stored. Only retention keeps anything in the visitor&apos;s browser, and it says so when you turn it on.</li>
        <li>It stays quiet for visitors whose browser sends Do Not Track or Global Privacy Control, and on localhost.</li>
        <li>Numbers are kept for 90 days.</li>
      </ul>
      {error ? (
        <Alert tone="error" role="alert" className="mt-3">
          {error}
        </Alert>
      ) : null}
      <div className="mt-4">
        {snippet ? (
          <ConfirmDialog
            trigger={
              <Button type="button" variant="outline">
                Turn off
              </Button>
            }
            tone="destructive"
            title="Turn off analytics?"
            description="Visits stop being counted. The key in your snippet stops working for good: turning analytics on again gives a new key, so you would have to paste the new snippet into your site and redeploy."
            confirmLabel="Turn off"
            pendingLabel="Turning off…"
            onConfirm={turnOff}
          />
        ) : (
          <Button id="analytics-on" type="button" onClick={() => void turnOn()} loading={busy}>
            {busy ? "Turning on…" : "Turn on analytics"}
          </Button>
        )}
      </div>
    </Card>
  );
}
