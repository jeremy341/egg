"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { api } from "@/components/api";
import { CopyField } from "@/components/copy-field";
import { Card } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import type { ProjectView } from "@/server/queries";

/** Set up the webhook that makes pushes to a Bitbucket repository deploy. */
export function BitbucketWebhookCard({ project }: { project: ProjectView }) {
  const router = useRouter();
  const url = `/api/projects/${encodeURIComponent(project.id)}/push-webhook`;
  const configured = project.bitbucketWebhook?.configured === true;
  /** Only held right after it is made: the secret cannot be shown again. */
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Both throw on failure, so a dialog shows the server's reason. */
  async function create() {
    const res = await api<{ secret: string }>(url, { method: "POST" });
    setSecret(res.secret);
    router.refresh();
  }
  async function remove() {
    await api(url, { method: "DELETE" });
    setSecret(null);
    router.refresh();
  }

  async function setUp() {
    setBusy(true);
    setError(null);
    try {
      await create();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not set up the webhook.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      id="push-webhook-heading"
      title="Bitbucket Push Webhook"
      description="Bitbucket tells Egg about each push, so this project deploys on its own."
      docsHref="/docs/hooks#hooks-bitbucket"
      docsTopic="Bitbucket push webhooks"
      docsLabel="Learn more"
    >
      {configured || secret ? (
        <div className="space-y-3">
          <p className="text-label text-muted-foreground">Webhook URL</p>
          <CopyField value={project.bitbucketWebhook?.url ?? ""} label="Bitbucket webhook URL" />
          {secret ? (
            <div className="motion-enter space-y-3">
              <p className="text-label text-muted-foreground">Secret</p>
              <CopyField value={secret} label="Bitbucket webhook secret" />
              <p className="text-label text-muted-foreground">
                In Bitbucket, open the repository settings, then Webhooks. Add a webhook with this URL and secret, and keep
                the trigger on repository push. Copy the secret now. For safety it is not shown again.
              </p>
            </div>
          ) : (
            <p className="text-muted-foreground">A secret is set and hidden. Make a new one if you need to add the webhook again.</p>
          )}
        </div>
      ) : (
        <p className="text-muted-foreground">Not set up. Set it up to get the URL and secret to add in Bitbucket.</p>
      )}
      {error ? (
        <Alert tone="error" role="alert" className="mt-3">
          {error}
        </Alert>
      ) : null}
      <div className="mt-4 flex flex-wrap gap-2">
        {configured || secret ? (
          <>
            <ConfirmDialog
              trigger={<Button type="button" variant="outline">Make a new secret</Button>}
              tone="destructive"
              title="Make a new secret?"
              description="Pushes signed with the current secret are refused until you paste the new one into Bitbucket."
              confirmLabel="Make a new secret"
              pendingLabel="Making…"
              onConfirm={create}
            />
            <ConfirmDialog
              trigger={<Button type="button" variant="outline">Turn off</Button>}
              tone="destructive"
              title="Turn off push deploys?"
              description="Egg forgets the secret and stops deploying on push. Delete the webhook in Bitbucket too."
              confirmLabel="Turn off"
              pendingLabel="Turning off…"
              onConfirm={remove}
            />
          </>
        ) : (
          <Button type="button" loading={busy} disabled={busy} onClick={() => void setUp()}>
            Set up push deploys
          </Button>
        )}
      </div>
    </Card>
  );
}
