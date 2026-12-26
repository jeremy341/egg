"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api } from "@/components/api";
import { TypedConfirmDialog } from "@/components/container-typed-confirm";
import { CopyField } from "@/components/copy-field";
import { OffsiteCard } from "@/components/database-offsite-card";
import { ENGINE_LABEL, databaseStatus, hourLabel } from "@/components/databases-view";
import { Card, Label } from "@/components/settings-ui";
import { StatusIndicator } from "@/components/status-dot";
import { AdvancedSection } from "@/components/ui/advanced-section";
import { Alert } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import type { DatabaseView, OffsiteResult } from "@/server/databases";

type Project = { id: string; name: string };
type Backups = {
  containerState: string;
  last: { at: string; result: "ok" | "failed" | "skipped"; message: string } | null;
  backups: { file: string; sizeBytes: number; createdAt: string }[];
};

const HOURS = Array.from({ length: 24 }, (_, h) => h);
const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function Note({ text }: { text: string | null }) {
  return text ? <p role="status" className="text-label text-muted-foreground">{text}</p> : null;
}

/** The connection: which app gets the variable, its name, and how to reach the database by hand. */
function ConnectionCard({ db, projects }: { db: DatabaseView; projects: Project[] }) {
  const router = useRouter();
  const [projectId, setProjectId] = useState(db.projectId ?? "");
  const [variable, setVariable] = useState(db.envName);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const changed = projectId !== (db.projectId ?? "") || variable !== db.envName;

  async function save() {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const res = await api<{ database: DatabaseView }>(`/api/databases/${db.id}`, {
        method: "PATCH",
        body: { projectId: projectId || null, ...(variable !== db.envName ? { envName: variable } : {}) },
      });
      const d = res.database;
      setNote(d.projectName ? `Saved. Deploy ${d.projectName} so it receives ${d.envName}.` : "Saved. The app keeps the old variable until its next deploy.");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      id="db-connection"
      title="Connection"
      description="Egg adds the connection URL, password included, to the app's production environment at each deploy. Previews do not get it."
      footer={
        <>
          {error ? <p role="alert" className="text-label text-destructive">{error}</p> : <Note text={note} />}
          <Button onClick={() => void save()} disabled={!changed} loading={busy}>{busy ? "Saving…" : "Save"}</Button>
        </>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <Label htmlFor="dbc-app">App</Label>
          <NativeSelect id="dbc-app" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            <option value="">No app</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </NativeSelect>
        </div>
        <div>
          <Label htmlFor="dbc-var">Variable name</Label>
          <Input id="dbc-var" value={variable} onChange={(e) => setVariable(e.target.value.toUpperCase())} className="font-mono" autoComplete="off" spellCheck={false} />
        </div>
      </div>
      <AdvancedSection title="Reach it by hand" summary="A shell, the port and where the data lives" className="mt-4">
        <div className="space-y-3 px-4 pb-4 text-label text-muted-foreground">
          <p>Open a {ENGINE_LABEL[db.engine]} shell from your server&apos;s terminal:</p>
          <CopyField label="Shell command" value={db.shellCommand} />
          <p>
            Other programs on the server reach it on <span className="font-mono text-foreground">127.0.0.1:{db.hostPort}</span>. It is
            never published to the internet. Apps in containers use the container name{" "}
            <span className="font-mono text-foreground">{db.container}</span>.
          </p>
          <p>
            Data volume <span className="font-mono text-foreground">{db.volume}</span>, scripts and dumps in{" "}
            <span className="font-mono text-foreground">{db.folder}</span>.
          </p>
        </div>
      </AdvancedSection>
    </Card>
  );
}

function PowerCard({ db }: { db: DatabaseView }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const stopped = db.state === "stopped";
  const retry = db.state === "failed" || db.state === "creating";

  async function power(action: "start" | "stop") {
    await api(`/api/databases/${db.id}/power`, { body: { action } });
    router.refresh();
  }

  return (
    <Card
      id="db-power"
      title="Running"
      description={stopped
        ? "Stopped. Its data is kept, and it stays stopped, even after the server restarts, until you press Start."
        : retry
          ? "The database is not running. Start tries again."
          : "Running. It restarts by itself if it crashes or the server restarts."}
      footer={
        <>
          {error ? <p role="alert" className="text-label text-destructive">{error}</p> : <span />}
          {stopped || retry ? (
            <Button
              loading={busy}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try { await power("start"); } catch (e) { setError(e instanceof Error ? e.message : "Could not start"); } finally { setBusy(false); }
              }}
            >
              {busy ? "Starting…" : "Start"}
            </Button>
          ) : (
            <ConfirmDialog
              title={`Stop ${db.name}?`}
              description={db.projectName ? `${db.projectName} cannot reach its database until you press Start.` : "Nothing can reach it until you press Start."}
              confirmLabel="Stop"
              pendingLabel="Stopping…"
              onConfirm={() => power("stop")}
              trigger={<Button variant="outline">Stop</Button>}
            />
          )}
        </>
      }
    >
      {db.lastError ? <Alert tone="error" title="Last error">{db.lastError}</Alert> : null}
    </Card>
  );
}

function BackupsCard({ db, version, onChanged }: { db: DatabaseView; version: number; onChanged: () => void }) {
  const router = useRouter();
  const [data, setData] = useState<Backups | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [backingUp, setBackingUp] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [hour, setHour] = useState(db.backupHour === null ? "off" : String(db.backupHour));
  const [keep, setKeep] = useState(String(db.backupKeep));
  const [saving, setSaving] = useState(false);
  const scheduleChanged = hour !== (db.backupHour === null ? "off" : String(db.backupHour)) || keep !== String(db.backupKeep);

  useEffect(() => {
    let live = true;
    api<Backups>(`/api/databases/${db.id}/backups`)
      .then((d) => { if (live) { setData(d); setLoadError(null); } })
      .catch((e: unknown) => { if (live) setLoadError(e instanceof Error ? e.message : "The dumps could not be listed."); });
    return () => { live = false; };
  }, [db.id, version]);

  async function backupNow() {
    setBackingUp(true);
    setNote(null);
    try {
      const res = await api<{ file: string; offsite: OffsiteResult | null }>(`/api/databases/${db.id}/backups`, { body: {} });
      const failed = res.offsite?.failed[0];
      setNote(`Saved ${res.file}.${failed ? ` It could not be copied to S3: ${failed.error}` : ""}`);
      onChanged();
    } catch (e) {
      setNote(e instanceof Error ? e.message : "The dump failed.");
    } finally {
      setBackingUp(false);
    }
  }

  async function saveSchedule() {
    setSaving(true);
    setNote(null);
    try {
      await api(`/api/databases/${db.id}`, { method: "PATCH", body: { backupHour: hour === "off" ? null : Number(hour), backupKeep: Number(keep) } });
      setNote("Schedule saved.");
      router.refresh();
    } catch (e) {
      setNote(e instanceof Error ? e.message : "Could not save the schedule.");
    } finally {
      setSaving(false);
    }
  }

  async function restore(file: string) {
    const res = await api<{ restored: string; safetyDump: string | null }>(`/api/databases/${db.id}/restore`, {
      body: { file, confirmName: db.name },
    });
    setNote(`Restored ${res.restored}.${res.safetyDump ? ` The data from just before is saved as ${res.safetyDump}, so you can go back.` : ""}`);
    onChanged();
  }

  const stopped = db.state === "stopped";
  return (
    <Card
      id="db-backups"
      title="Dumps"
      description="Each dump is read back after it is written, to check that it restores. Dumps are kept on the same server; turn on off-server copies below in case the server is lost. There is no point-in-time restore, only the moment of each dump."
      footer={
        <>
          <Note text={note} />
          <Button variant="outline" onClick={() => void backupNow()} loading={backingUp} disabled={stopped}>
            {backingUp ? "Dumping…" : "Back up now"}
          </Button>
        </>
      }
    >
      {loadError ? <Alert tone="error" role="alert">{loadError}</Alert> : null}
      {data?.last && data.last.result !== "ok" ? (
        <Alert tone="warning" title={`The last dump ${data.last.result === "failed" ? "failed" : "was skipped"}`} className="mb-3">
          {when(data.last.at)}. {data.last.message}
        </Alert>
      ) : null}
      {data === null && !loadError ? (
        <p className="text-label text-muted-foreground">Reading the dumps from the server…</p>
      ) : data && data.backups.length === 0 ? (
        <p className="text-label text-muted-foreground">No dumps yet.</p>
      ) : data ? (
        <ul className="hairline-y rounded-md shadow-border-small">
          {data.backups.map((b) => (
            <li key={b.file} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
              <div className="min-w-0">
                <p className="truncate font-mono text-label">{b.file}</p>
                <p className="text-label text-muted-foreground">{when(b.createdAt)} · {size(b.sizeBytes)}</p>
              </div>
              <TypedConfirmDialog
                title={`Restore ${db.name} from this dump?`}
                description={`The data is replaced with ${b.file}. Egg dumps the current data first, so you can undo this.${db.engine === "postgres" ? " Tables created after this dump are kept." : " Redis restarts, so connections drop for a moment."}`}
                expected={db.name}
                confirmLabel="Restore"
                pendingLabel="Restoring…"
                onConfirm={() => restore(b.file)}
                trigger={<Button variant="outline" size="sm" disabled={stopped}>Restore<span className="sr-only"> {b.file}</span></Button>}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <AdvancedSection title="Schedule" summary={db.backupHour === null ? "No scheduled dumps" : `Daily at ${hourLabel(db.backupHour)}, keeps ${db.backupKeep}`} className="mt-4">
        <div className="flex flex-wrap items-end gap-3 px-4 pb-4">
          <div>
            <Label htmlFor="dbb-hour">Daily dump</Label>
            <NativeSelect id="dbb-hour" value={hour} onChange={(e) => setHour(e.target.value)}>
              {HOURS.map((h) => <option key={h} value={String(h)}>At {hourLabel(h)}</option>)}
              <option value="off">Off</option>
            </NativeSelect>
          </div>
          <div>
            <Label htmlFor="dbb-keep">Dumps to keep</Label>
            <Input id="dbb-keep" value={keep} onChange={(e) => setKeep(e.target.value)} inputMode="numeric" className="w-24 font-mono" />
          </div>
          <Button variant="outline" onClick={() => void saveSchedule()} disabled={!scheduleChanged} loading={saving}>
            {saving ? "Saving…" : "Save schedule"}
          </Button>
        </div>
      </AdvancedSection>
    </Card>
  );
}

function DeleteCard({ db }: { db: DatabaseView }) {
  const router = useRouter();
  const [deleteData, setDeleteData] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const checkId = useId();

  async function remove() {
    const result = await api<{ offsiteCopies: string; message: string }>(`/api/databases/${db.id}`, { method: "DELETE", body: { confirmName: db.name, ...(deleteData ? { deleteData: true } : {}) } });
    // The database is gone, but its S3 copies are not yet: say so before leaving.
    if (result.offsiteCopies === "pending") return setPending(result.message);
    router.push("/databases");
    router.refresh();
  }

  return (
    <Card
      id="db-delete"
      title="Delete database"
      tone="danger"
      description={db.serverConnected
        ? "Removes the container and its dump timer, and forgets the database in Egg. The data volume and the dumps stay on the server unless you also tick the box below."
        : "Its server is disconnected. This removes only Egg's record, including the saved password. Nothing on the server is touched."}
      footer={
        <>
          <span />
          <TypedConfirmDialog
            title={deleteData ? `Delete ${db.name} and all its data?` : `Delete ${db.name}?`}
            description={deleteData
              ? "The data volume and every dump are deleted for good. This cannot be undone."
              : db.serverConnected
                ? `The data stays on the server in the volume ${db.volume}.`
                : "Egg forgets the saved password. Copy it first if you still need it."}
            expected={db.name}
            confirmLabel={deleteData ? "Delete with data" : "Delete"}
            pendingLabel="Deleting…"
            onConfirm={remove}
            trigger={<Button variant="destructive">Delete…</Button>}
          />
        </>
      }
    >
      {pending ? (
        <Alert tone="error" role="alert" title="Database deleted">{pending} <Link href="/databases" className="link">Back to databases</Link></Alert>
      ) : null}
      <p className="mb-2 text-label text-muted-foreground">Copies of its dumps in S3 are kept unless you also delete the data.</p>
      {db.serverConnected ? (
        <label htmlFor={checkId} className="flex items-start gap-2 text-label">
          <input id={checkId} type="checkbox" className="mt-0.5 size-4" checked={deleteData} onChange={(e) => setDeleteData(e.target.checked)} />
          <span>Also delete the data volume and every dump, including copies in S3. This cannot be undone.</span>
        </label>
      ) : null}
      {db.projectName ? (
        <p className="mt-2 text-label text-muted-foreground">
          {db.projectName} keeps its {db.envName} until its next deploy. Redeploy it afterwards.
        </p>
      ) : null}
    </Card>
  );
}

export function DatabaseDetail({ db, projects }: { db: DatabaseView; projects: Project[] }) {
  const s = databaseStatus(db);
  // Bumped after a dump or a restore, so both lists are read again.
  const [version, setVersion] = useState(0);
  const changed = () => setVersion((n) => n + 1);
  return (
    <div className="space-y-6">
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-label text-muted-foreground">
        <StatusIndicator tone={s.tone} label={s.label} />
        <span>{ENGINE_LABEL[db.engine]} {db.version}</span>
        <span>{db.serverAddress}</span>
        {db.projectSlug ? <Link href={`/projects/${db.projectSlug}`} className="link">{db.projectName}</Link> : null}
      </p>
      <ConnectionCard db={db} projects={projects} />
      <PowerCard db={db} />
      <BackupsCard db={db} version={version} onChanged={changed} />
      <OffsiteCard db={db} version={version} onRestored={changed} />
      <DeleteCard db={db} />
    </div>
  );
}
