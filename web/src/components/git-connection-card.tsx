"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { api, apiErrorCode } from "@/components/api";
import { providerLabel } from "@/components/repository-source";
import { Card, Label } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { toast } from "@/components/ui/toast";
import type { ConnectionView } from "@/server/project-connection";
import type { ProjectView } from "@/server/queries";

/** The select value for "no connection". Connection ids are never this word. */
const PUBLIC = "public";

/** Whose credential the project deploys with, in one sentence. */
export function connectionStatus(view: ConnectionView): string {
  const name = providerLabel(view.provider);
  if (view.holder === "you") {
    const label = view.options.find((o) => o.id === view.currentId)?.label;
    return `${view.repo} deploys with your ${name} connection${label ? `, ${label}` : ""}.`;
  }
  if (view.holder === "other") return `${view.repo} still uses a ${name} connection that belongs to someone else.`;
  return `${view.repo} deploys without a ${name} connection, as a public repository.`;
}

/** Projects with no provider to connect to (images, plain Git URLs) do not get the card. */
export function hasGitConnection(project: Pick<ProjectView, "repo" | "deploymentMode" | "prebuiltImage">): boolean {
  return project.repo !== null && project.deploymentMode !== "image" && project.prebuiltImage === null;
}

/** Swap the Git connection a project deploys with, such as one a departed member left behind. */
export function GitConnectionCard({ project }: { project: ProjectView }) {
  const router = useRouter();
  const url = `/api/projects/${encodeURIComponent(project.id)}/connection`;
  const [view, setView] = useState<ConnectionView | null>(null);
  const [choice, setChoice] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** The server says this project has no provider to connect to, such as a plain Git URL. */
  const [none, setNone] = useState(false);
  /** The server says only the owner may change it. Others read that, not an error. */
  const [ownerOnly, setOwnerOnly] = useState<string | null>(null);

  function show(next: ConnectionView) {
    setView(next);
    // Never preselect "public" for a private repository's owner: they choose it themselves.
    setChoice(next.options.find((o) => o.id !== next.currentId)?.id ?? "");
  }

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const res = await api<{ connection: ConnectionView }>(url);
        if (live) show(res.connection);
      } catch (err) {
        if (!live) return;
        if (apiErrorCode(err) === "validation") setNone(true);
        else if (apiErrorCode(err) === "forbidden" && err instanceof Error) setOwnerOnly(err.message);
        else setError(err instanceof Error ? err.message : "Could not load the Git connection.");
      }
    })();
    return () => {
      live = false;
    };
  }, [url, attempt]);

  /** Throws on failure, so the dialog shows the server's reason. */
  async function replace() {
    const res = await api<{ connection: ConnectionView }>(url, {
      method: "PUT",
      body: { connectionId: choice === PUBLIC ? null : choice },
    });
    show(res.connection);
    toast.success("Git connection replaced");
    // Switching provider connections turns automatic deploys off, so the rest of the page has to catch up.
    router.refresh();
  }

  if (none) return null;

  const name = view ? providerLabel(view.provider) : "";
  const choices = view
    ? [
        ...view.options.filter((o) => o.id !== view.currentId),
        ...(view.publicAllowed && view.holder !== "none" ? [{ id: PUBLIC, label: "No connection (public repository)" }] : []),
      ]
    : [];
  const chosen = choices.find((c) => c.id === choice);

  return (
    <Card
      id="connection-heading"
      title="Git Connection"
      description="The account Egg uses to read this project’s repository. It has to be the project owner’s."
    >
      <div className="space-y-4">
        {error ? (
          <Alert
            tone="error"
            role="alert"
            action={<Button variant="outline" size="sm" onClick={() => { setError(null); setAttempt((n) => n + 1); }}>Try again</Button>}
          >
            {error}
          </Alert>
        ) : null}
        {ownerOnly ? <p className="text-muted-foreground">{ownerOnly}</p> : null}
        {!view && !error && !ownerOnly ? <p role="status" className="text-muted-foreground">Loading…</p> : null}
        {view ? (
          view.holder === "other" ? (
            <Alert tone="warning">
              {connectionStatus(view)} Replace it with your own so the project does not depend on their account.
              {project.hookActive ? " They may also know the deploy hook address. Make a new one under Automation." : ""}
            </Alert>
          ) : (
            <p className="break-words">{connectionStatus(view)}</p>
          )
        ) : null}
        {view && choices.length > 0 ? (
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-0 flex-1 max-sm:basis-full">
              <Label htmlFor="connection-choice">Replace with</Label>
              <NativeSelect id="connection-choice" value={choice} onChange={(e) => setChoice(e.target.value)}>
                {choice === "" ? <option value="">Choose a connection</option> : null}
                {choices.map((c) => (
                  <option key={c.id} value={c.id}>{c.label}</option>
                ))}
              </NativeSelect>
            </div>
            <ConfirmDialog
              trigger={<Button variant="outline" disabled={!chosen}>Replace</Button>}
              title="Replace the Git connection?"
              description={
                <>
                  Egg first checks that {choice === PUBLIC ? "the repository is public" : <span className="break-words">{chosen?.label}</span>}
                  {choice === PUBLIC ? "" : " can read the repository"}. The next deployment uses it, and the running app is not touched.
                  {view && view.provider !== "github" && project.autoDeploy
                    ? " Automatic deploys switch off, because their webhook was set up with the old connection. Turn them on again afterwards."
                    : ""}
                </>
              }
              confirmLabel="Replace"
              pendingLabel="Checking…"
              onConfirm={replace}
            />
          </div>
        ) : null}
        {view && view.options.every((o) => o.id === view.currentId) ? (
          <p className="text-label text-muted-foreground">
            {view.provider === "github"
              ? "To use another GitHub account, install the GitHub App there and link it from New project. An installation can be linked by one Egg account only, so if a former member linked it, reinstall the app on GitHub first."
              : `To use another account, add a ${name} connection for this server from New project. It then appears here.`}
          </p>
        ) : null}
      </div>
    </Card>
  );
}
