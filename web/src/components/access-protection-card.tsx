"use client";

import { useEffect, useState } from "react";
import { api } from "@/components/api";
import { Card } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";

/**
 * Egg cannot protect apps yet: no gateway checks a visitor before the request
 * reaches the site. So there is nothing to set up. A project that saved a
 * protection mode earlier is told that its site is public, and can remove it.
 */
export function AccessProtectionCard({ projectId }: { projectId: string }) {
  const url = `/api/projects/${encodeURIComponent(projectId)}/access-protection`;
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    // Only the owner may read this; anyone else has nothing to be shown here.
    api<{ mode: string }>(url)
      .then((view) => { if (live) setSaved(view.mode !== "open"); })
      .catch(() => {});
    return () => { live = false; };
  }, [url]);

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await api(url, { method: "PUT", body: { mode: "open", excludedPaths: [] } });
      setSaved(false);
      toast.success("Setting removed");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not remove the setting.");
    } finally {
      setBusy(false);
    }
  }

  if (!saved) return null;
  return (
    <Card id="access-protection-heading" title="Access protection" description="This setting does not protect your site.">
      <Alert tone="error" role="alert">
        This project has a password or sign-in setting saved, but Egg does not check visitors yet. Anyone with the
        address can see the site.
      </Alert>
      {error ? <p role="alert" className="text-label text-destructive">{error}</p> : null}
      <Button type="button" variant="outline" className="min-h-10" loading={busy} onClick={() => void remove()}>
        Remove the setting
      </Button>
    </Card>
  );
}
