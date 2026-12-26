"use client";

import { useEffect, useId, useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/components/api";
import { TypedConfirmDialog } from "@/components/container-typed-confirm";
import { Card } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { DatabaseView, OffsiteCopy, OffsiteResult } from "@/server/databases";

type Listing = { enabled: boolean; configured: boolean; problem: string | null; copies: OffsiteCopy[] };

const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Copies of the dumps in S3 storage. `version` changes when a new dump was made, to read the list again. */
export function OffsiteCard({ db, version, onRestored }: { db: DatabaseView; version: number; onRestored: () => void }) {
  const router = useRouter();
  const switchId = useId();
  const [data, setData] = useState<Listing | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [on, setOn] = useState(db.offsiteBackups);
  const [busy, setBusy] = useState<"switch" | "copy" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api<Listing>(`/api/databases/${db.id}/offsite-copies`)
      .then((d) => { if (live) { setData(d); setLoadError(null); } })
      .catch((e: unknown) => { if (live) setLoadError(e instanceof Error ? e.message : "Request failed."); });
    return () => { live = false; };
  }, [db.id, version, reload]);

  async function toggle(next: boolean) {
    setBusy("switch");
    setError(null);
    setNote(null);
    try {
      await api(`/api/databases/${db.id}`, { method: "PATCH", body: { offsiteBackups: next } });
      setOn(next);
      setNote(next ? "On. New dumps are copied to S3." : "Off. Copies already in S3 are kept.");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not change the setting.");
    } finally {
      setBusy(null);
    }
  }

  async function copyNow() {
    setBusy("copy");
    setError(null);
    setNote(null);
    try {
      const res = await api<OffsiteResult>(`/api/databases/${db.id}/offsite-copies`, { method: "POST" });
      if (res.failed.length > 0) setError(`${res.failed.length} could not be copied. ${res.failed[0].file}: ${res.failed[0].error}`);
      setNote(res.copied.length > 0 ? `Copied ${res.copied.length} to S3.` : res.failed.length > 0 ? null : "Everything is already in S3.");
      setReload((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The copy failed.");
    } finally {
      setBusy(null);
    }
  }

  async function restore(file: string) {
    const res = await api<{ restored: string; safetyDump: string | null }>(`/api/databases/${db.id}/restore`, {
      body: { file, confirmName: db.name, source: "offsite" },
    });
    setError(null);
    setNote(`Restored ${res.restored}.${res.safetyDump ? ` The data from just before is saved on the server as ${res.safetyDump}.` : ""}`);
    onRestored();
  }

  const stopped = db.state === "stopped";
  return (
    <Card
      id="db-offsite"
      title="Off-server copies"
      description="Keep a copy of each dump in S3 storage, so you can still restore if the server is lost."
      footer={
        <>
          <p role="status" className="min-w-0 text-label text-muted-foreground">{note}</p>
          <Button variant="outline" onClick={() => void copyNow()} loading={busy === "copy"} disabled={!on || !data?.configured || busy !== null}>
            {busy === "copy" ? "Copying…" : "Copy now"}
          </Button>
        </>
      }
    >
      <label htmlFor={switchId} className="flex min-h-10 items-center gap-2">
        <input
          id={switchId}
          type="checkbox"
          role="switch"
          className="size-4"
          checked={on}
          // It can always be turned off; turning it on needs working storage.
          disabled={busy !== null || (!on && !data?.configured)}
          onChange={(e) => void toggle(e.target.checked)}
        />
        <span>Copy dumps off this server</span>
      </label>
      {error ? <Alert tone="error" role="alert" className="mt-3">{error}</Alert> : null}
      {loadError ? (
        <Alert tone="error" role="alert" className="mt-3" action={<Button variant="outline" size="sm" onClick={() => setReload((n) => n + 1)}>Try again</Button>}>
          The copies could not be listed. {loadError}
        </Alert>
      ) : data === null ? (
        <p className="mt-3 text-label text-muted-foreground">Looking for copies…</p>
      ) : !data.configured ? (
        <Alert tone="warning" title="S3 storage is not set up" className="mt-3">
          {data.problem}
        </Alert>
      ) : data.copies.length === 0 ? (
        <p className="mt-3 text-label text-muted-foreground">No copies yet.</p>
      ) : (
        <ul className="hairline-y mt-3 rounded-md shadow-border-small">
          {data.copies.map((c) => (
            <li key={c.file} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
              <div className="min-w-0">
                <p className="truncate font-mono text-label">{c.file}</p>
                <p className="text-label text-muted-foreground">{when(c.createdAt)} · {size(c.sizeBytes)}</p>
              </div>
              <TypedConfirmDialog
                title={`Restore ${db.name} from this copy?`}
                description={`The data is replaced with the copy of ${c.file} from S3. Egg dumps the current data first, so you can undo this.${db.engine === "postgres" ? " Tables created after this dump are kept." : " Redis restarts, so connections drop for a moment."}`}
                expected={db.name}
                confirmLabel="Restore"
                pendingLabel="Restoring…"
                onConfirm={() => restore(c.file)}
                trigger={<Button variant="outline" size="sm" disabled={stopped}>Restore<span className="sr-only"> the copy of {c.file}</span></Button>}
              />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
