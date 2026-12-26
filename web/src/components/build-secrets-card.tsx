"use client";

import { useEffect, useRef, useState } from "react";
import { PencilSimpleIcon, TrashIcon } from "@phosphor-icons/react";
import { api } from "@/components/api";
import { Card, Label } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { fieldClass, Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type BuildSecret = { name: string; createdAt: string; updatedAt: string };

/**
 * Build-only secrets of a Dockerfile project. The server never sends a value back, so this card
 * only lists names. After a switch away from Dockerfile it stays while secrets are stored, so
 * they can still be removed.
 */
export function BuildSecretsCard({ projectId, dockerfile }: { projectId: string; dockerfile: boolean }) {
  const [secrets, setSecrets] = useState<BuildSecret[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const valueRef = useRef<HTMLTextAreaElement>(null);
  const base = `/api/projects/${projectId}/build-secrets`;

  useEffect(() => {
    let live = true;
    api<{ names: BuildSecret[] }>(base)
      .then((r) => {
        if (!live) return;
        setSecrets(r.names);
        setLoadError(null);
      })
      .catch((e) => {
        if (live) setLoadError(e instanceof Error ? e.message : "The build secrets could not be loaded.");
      });
    return () => {
      live = false;
    };
  }, [base, attempt]);

  if (!dockerfile && !secrets?.length) return null;

  const replacing = secrets?.some((s) => s.name === name.trim()) ?? false;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(null);
    setSaving(true);
    try {
      const r = await api<{ saved: BuildSecret }>(`${base}/${encodeURIComponent(name.trim())}`, {
        method: "PUT",
        body: { value },
      });
      setSecrets((list) =>
        [...(list ?? []).filter((s) => s.name !== r.saved.name), r.saved].sort((a, b) => (a.name < b.name ? -1 : 1)),
      );
      setSaved(`Saved ${r.saved.name}. Deploy again to build with it.`);
      setName("");
      setValue("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save");
    } finally {
      setSaving(false);
    }
  }

  async function remove(target: string) {
    await api(`${base}/${encodeURIComponent(target)}`, { method: "DELETE" });
    setSaved(null);
    // After the dialog has closed, so it does not close along with its row.
    window.setTimeout(() => setSecrets((list) => list?.filter((s) => s.name !== target) ?? null), 180);
  }

  return (
    <Card
      id="build-secrets-heading"
      title="Build Secrets"
      description="Private values your Dockerfile needs while it builds, such as a package registry token. The running app does not get them."
    >
      {!dockerfile ? (
        <Alert tone="info" className="mb-3">
          These are not used now, because this project is not built from a Dockerfile.
        </Alert>
      ) : null}
      <p className="text-label text-muted-foreground">
        Only production builds get them. Pull request previews never do. Read one in your Dockerfile with{" "}
        <code className="mt-1 block font-mono break-words">RUN --mount=type=secret,id=NAME cat /run/secrets/NAME</code>
      </p>

      {dockerfile ? (
        <form onSubmit={save} className="mt-4 grid gap-3">
          <div>
            <Label htmlFor="bs-name">Name</Label>
            <Input
              id="bs-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="NPM_TOKEN"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              className="font-mono"
            />
          </div>
          <div>
            <Label htmlFor="bs-value">Value</Label>
            <textarea
              id="bs-value"
              ref={valueRef}
              rows={2}
              value={value}
              maxLength={10_000}
              onChange={(e) => setValue(e.target.value)}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-describedby="bs-value-note"
              className={cn(fieldClass, "h-auto min-h-16 resize-y py-2 font-mono max-sm:h-auto")}
            />
            <p id="bs-value-note" className="mt-1.5 text-label text-muted-foreground">
              {replacing
                ? "This name is already stored. Saving replaces its value."
                : "Stored encrypted. It is never shown again."}
            </p>
          </div>
          <Button type="submit" className="justify-self-start" disabled={!name.trim() || !value} loading={saving}>
            {saving ? "Saving…" : replacing ? "Replace" : "Save"}
          </Button>
        </form>
      ) : null}
      {error ? (
        <Alert tone="error" role="alert" className="mt-3">
          {error}
        </Alert>
      ) : null}
      <p role="status" className={cn("text-label text-muted-foreground", saved && "mt-3")}>
        {saved}
      </p>

      {loadError ? (
        <Alert
          tone="error"
          role="alert"
          className="mt-4"
          action={
            <Button type="button" variant="outline" size="sm" onClick={() => { setLoadError(null); setAttempt((n) => n + 1); }}>
              Try again
            </Button>
          }
        >
          {loadError}
        </Alert>
      ) : secrets === null ? (
        <p className="mt-4 text-label text-muted-foreground">Loading…</p>
      ) : secrets.length === 0 ? (
        <p className="mt-4 text-muted-foreground">No build secrets yet.</p>
      ) : (
        <ul className="hairline-y mt-4 overflow-hidden rounded-md shadow-border-base">
          {secrets.map((s) => (
            <li key={s.name} className="flex items-center justify-between gap-3 px-3 py-2.5">
              <span className="min-w-0">
                <span className="block truncate font-mono text-[13px]">{s.name}</span>
                <span className="block text-label text-muted-foreground">
                  Changed {new Date(s.updatedAt).toLocaleDateString(undefined, { dateStyle: "medium" })}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
                {dockerfile ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Replace the value of ${s.name}`}
                    onClick={() => {
                      setName(s.name);
                      setValue("");
                      valueRef.current?.focus();
                    }}
                  >
                    <PencilSimpleIcon />
                  </Button>
                ) : null}
                <ConfirmDialog
                  tone="destructive"
                  title={`Delete ${s.name}?`}
                  description="The next production build will not have it, and fails if the Dockerfile requires it."
                  confirmLabel="Delete"
                  pendingLabel="Deleting…"
                  onConfirm={() => remove(s.name)}
                  trigger={
                    <Button variant="ghost" size="icon-sm" aria-label={`Delete ${s.name}`}>
                      <TrashIcon />
                    </Button>
                  }
                />
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
