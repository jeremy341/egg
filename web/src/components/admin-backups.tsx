"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircleIcon, MinusCircleIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { api } from "@/components/api";
import { CopyField } from "@/components/copy-field";
import { PageHeader } from "@/components/page-header";
import { Card } from "@/components/settings-ui";
import { AdvancedSection } from "@/components/ui/advanced-section";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { CHECK_WORD, checkTitle, runState, sizeText, type CheckStatus, type RunState } from "@/lib/backup-view";
import type { BackupCheckResult, BackupListEntry } from "@/server/backup-check";

export type BackupsData = {
  status: {
    enabled: boolean;
    intervalHours: number | null;
    lastOkAt: string | null;
    lastFailureAt: string | null;
    overdue: boolean;
  };
  offsite: {
    configured: boolean;
    problem: string | null;
    target: string | null;
    lastUploadAt: string | null;
    lastUploadFile: string | null;
  };
  runs: BackupListEntry[];
};

type ManualRun = { running: true } | { result: { ok: boolean; remoteOk: boolean; error: string | null } };

const STATE: Record<RunState, { label: string; variant: "secondary" | "destructive" | "outline" }> = {
  saved: { label: "Saved", variant: "secondary" },
  running: { label: "In progress", variant: "outline" },
  failed: { label: "Failed", variant: "destructive" },
  removed: { label: "File removed", variant: "outline" },
};

const message = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function without<T>(record: Record<string, T>, id: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== id));
}

const STATUS_ICON: Record<CheckStatus, { Icon: typeof CheckCircleIcon; className: string }> = {
  pass: { Icon: CheckCircleIcon, className: "text-[var(--tone-success-icon)]" },
  fail: { Icon: WarningCircleIcon, className: "text-[var(--tone-error-icon)]" },
  skip: { Icon: MinusCircleIcon, className: "text-muted-foreground" },
};

/** The result of one restore check, one plain sentence per test. The script's own words are folded away. */
export function CheckResult({ check }: { check: BackupCheckResult }) {
  return (
    <div className="space-y-3">
      <Alert
        tone={check.ok ? "success" : "error"}
        role={check.ok ? "status" : "alert"}
        title={check.ok ? "This backup can be restored" : "Do not rely on this backup"}
      >
        {check.ok
          ? "Egg opened a temporary copy and tested it. Nothing was restored or changed."
          : "At least one test failed. Make a new backup and check that one. Keep older backups that passed."}
      </Alert>
      <ul className="space-y-1.5">
        {check.lines.map((line) => {
          const { Icon, className } = STATUS_ICON[line.status];
          return (
            <li key={line.name} className="flex items-start gap-2">
              <Icon aria-hidden="true" className={`mt-0.5 size-4 shrink-0 ${className}`} />
              <span>
                <span className="sr-only">{CHECK_WORD[line.status]}: </span>
                {checkTitle(line)}
                {line.status === "skip" ? <span className="text-muted-foreground"> (not checked: nothing to test)</span> : null}
              </span>
            </li>
          );
        })}
      </ul>
      <AdvancedSection title="Technical details">
        <ul className="space-y-1 font-mono text-label text-muted-foreground">
          {check.lines.map((line) => (
            <li key={line.name} className="break-words">
              {line.status.toUpperCase()} {line.name}: {line.detail}
            </li>
          ))}
        </ul>
      </AdvancedSection>
    </div>
  );
}

function BackupRow({
  run,
  now,
  checking,
  anyChecking,
  check,
  error,
  onCheck,
}: {
  run: BackupListEntry;
  now: number;
  checking: boolean;
  anyChecking: boolean;
  check: BackupCheckResult | null;
  error: string | null;
  onCheck: () => void;
}) {
  const state = runState(run, now);
  return (
    <li className="space-y-3 p-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{when(run.startedAt)}</span>
            <Badge variant={STATE[state].variant}>{STATE[state].label}</Badge>
            {run.ok && !run.remoteOk ? <Badge variant="destructive">Off-site copy failed</Badge> : null}
          </p>
          <p className="mt-0.5 break-all text-label text-muted-foreground">
            {state === "failed"
              ? (run.error ?? "It did not finish.")
              : state === "removed"
                ? "Egg keeps only the newest backups, so this file is gone."
                : state === "running"
                  ? "Egg is writing this backup."
                  : `${sizeText(run.bytes)} · ${run.uploadedAt ? `Copied to S3 on ${when(run.uploadedAt)} · ` : ""}${
                      run.lastCheck
                        ? `${run.lastCheck.ok ? "Passed" : "Failed"} a restore check on ${when(run.lastCheck.at)}`
                        : "Not checked yet"
                    }`}
          </p>
          {run.ok && !run.remoteOk && run.error ? <p className="mt-0.5 break-words text-label text-destructive">{run.error}</p> : null}
        </div>
        {state === "saved" ? (
          <Button type="button" variant="outline" size="sm" loading={checking} disabled={anyChecking} onClick={onCheck}>
            {checking ? "Checking…" : "Check backup"}
            <span className="sr-only"> from {when(run.startedAt)}</span>
          </Button>
        ) : null}
      </div>
      {error ? <Alert tone="error" role="alert">{error}</Alert> : null}
      {check ? <CheckResult check={check} /> : null}
    </li>
  );
}

const S3_SETTINGS = `BACKUP_S3_ENDPOINT=https://s3.us-east-1.amazonaws.com
BACKUP_S3_REGION=us-east-1
BACKUP_S3_BUCKET=my-egg-backups
BACKUP_S3_ACCESS_KEY_ID=
BACKUP_S3_SECRET_ACCESS_KEY=`;

/** Whether copies leave this server, how the last one went, and how to set that up and get one back. */
function Offsite({ data }: { data: BackupsData }) {
  const { offsite, runs } = data;
  const newest = runs.find((run) => run.ok && run.finishedAt !== null);
  return (
    <Card
      id="offsite-heading"
      title="Off-server copies"
      description="A copy somewhere else is still there if this server or its disk is lost."
    >
      <div className="space-y-4">
        {offsite.problem ? (
          <Alert tone="warning" title="S3 copies are not working">
            {offsite.problem}. Correct the settings and restart Egg.
          </Alert>
        ) : offsite.target ? (
          <p>
            New backups are copied to <code className="break-all font-mono text-[13px]">{offsite.target}</code>.
          </p>
        ) : (
          <p className="text-muted-foreground">Copies to S3 storage are not set up.</p>
        )}
        {newest && !newest.remoteOk ? (
          <Alert tone="error" title="The newest backup is only on this server">
            {newest.error ?? "Copying it off the server failed."}
          </Alert>
        ) : null}
        {offsite.lastUploadAt ? (
          <p className="text-label text-muted-foreground">
            Last copy to S3: <time dateTime={offsite.lastUploadAt}>{when(offsite.lastUploadAt)}</time>
            {offsite.lastUploadFile ? <span className="break-all font-mono">, {offsite.lastUploadFile}</span> : null}
          </p>
        ) : offsite.configured ? (
          <p className="text-label text-muted-foreground">Nothing has been copied to S3 yet. Press Back up now to try it.</p>
        ) : null}

        <AdvancedSection title="Set up S3 storage" summary="Works with AWS S3, R2, B2, MinIO and others">
          <div className="space-y-3">
            <p className="text-muted-foreground">
              Add these to the file with Egg&apos;s settings (.env with Docker, web/.env.local without), fill in your own
              values and restart Egg. Use a key that may only write to this bucket. Egg never deletes copies there, so
              set a lifecycle rule on the bucket to remove old ones.
            </p>
            <pre className="overflow-x-auto rounded-md border bg-muted/40 p-3 font-mono text-[12.5px] leading-5">{S3_SETTINGS}</pre>
          </div>
        </AdvancedSection>
        <AdvancedSection title="Get a copy back" summary="Download it on the server, then restore it">
          <div className="space-y-3">
            <p className="text-muted-foreground">
              In Egg&apos;s folder on the server, list the copies and download one. Listing and downloading need a key
              that may read the bucket. With Docker Compose, see the self-hosting guide.
            </p>
            <CopyField label="Command that lists the copies" value="node web/scripts/backup-s3.mjs list" />
            <CopyField label="Command that downloads a copy" value="node web/scripts/backup-s3.mjs get egg-<time>.db.gz backups/egg-<time>.db.gz" />
          </div>
        </AdvancedSection>
      </div>
    </Card>
  );
}

/** Everything that needs no request, so it can be rendered and tested from plain data. */
export function BackupsView({
  data,
  now,
  running,
  onRun,
  checkingId = null,
  checks = {},
  checkErrors = {},
  onCheck,
}: {
  data: BackupsData;
  now: number;
  running: boolean;
  onRun: () => void;
  checkingId?: string | null;
  checks?: Record<string, BackupCheckResult>;
  checkErrors?: Record<string, string>;
  onCheck: (id: string) => void;
}) {
  const { status, runs } = data;
  const newest = runs.find((run) => run.available)?.file ?? "egg-<time>.db.gz";
  return (
    <div className="space-y-6">
      {status.overdue ? (
        <Alert tone="warning" title="A backup is overdue">
          {status.lastOkAt ? `The last good one is from ${when(status.lastOkAt)}. ` : "No backup has worked yet. "}
          Press Back up now. If it fails, check the server log and that the worker is running.
        </Alert>
      ) : null}
      <Card
        id="backups-heading"
        title="Your backups"
        description="A backup holds Egg's own database: accounts, projects and settings. It does not hold the files of your apps."
        footer={
          <>
            <p className="min-w-0 flex-1 basis-64 text-label text-muted-foreground">
              {status.enabled
                ? `Automatic backups are on, every ${status.intervalHours} ${status.intervalHours === 1 ? "hour" : "hours"}.`
                : "Automatic backups are off. See Turn on automatic backups below."}
            </p>
            <Button type="button" loading={running} onClick={onRun}>
              {running ? "Backing up…" : "Back up now"}
            </Button>
          </>
        }
      >
        {runs.length === 0 ? (
          <EmptyState
            size="compact"
            className="py-2"
            title="No backups yet"
            description="Press Back up now to make the first one. Backups made with deploy/backup.sh are not listed here."
          />
        ) : (
          <ul className="divide-y rounded-lg border">
            {runs.map((run) => (
              <BackupRow
                key={run.id}
                run={run}
                now={now}
                checking={checkingId === run.id}
                anyChecking={checkingId !== null}
                check={checks[run.id] ?? null}
                error={checkErrors[run.id] ?? null}
                onCheck={() => onCheck(run.id)}
              />
            ))}
          </ul>
        )}
      </Card>

      <Offsite data={data} />

      <Alert tone="note" title="Keep APP_SECRET somewhere else too">
        SSH keys and variables inside a backup are locked with APP_SECRET, which is not in the backup. Without it, a
        restored Egg cannot open them.
      </Alert>

      {!status.enabled ? (
        <AdvancedSection title="Turn on automatic backups" summary="One line in Egg's settings file, then a restart">
          <div className="space-y-3">
            <p className="text-muted-foreground">
              Add this line to the file with Egg&apos;s settings (.env with Docker, web/.env.local without) and restart Egg.
              It makes a backup every 24 hours.
            </p>
            <CopyField label="Setting for a backup every 24 hours" value="BACKUP_SCHEDULE_HOURS=24" />
          </div>
        </AdvancedSection>
      ) : null}
      <AdvancedSection title="Restore a backup" summary="Done on the server, with Egg stopped">
        <div className="space-y-3">
          <p className="text-muted-foreground">
            A restore replaces the whole database, so Egg cannot do it while it runs. Check the backup here first. Then,
            in Egg&apos;s folder on the server, see what a restore would do. This changes nothing:
          </p>
          <CopyField label="Command that shows what a restore would do" value={`sh deploy/restore.sh "path/to/${newest}" --dry-run`} />
          <p className="text-muted-foreground">
            Stop Egg, and run the same command without <code className="font-mono">--dry-run</code>. The script keeps the
            current database beside the restored one. Replace path/to with your backup folder: BACKUP_DIR, or the
            folder named backups next to the database.
          </p>
        </div>
      </AdvancedSection>
    </div>
  );
}

/** Administrator page over GET and POST /api/admin/backups and POST /api/admin/backups/[id]/check. */
export function AdminBackups() {
  const [data, setData] = useState<{ value: BackupsData; now: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "success" | "warning"; text: string } | null>(null);
  const [running, setRunning] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, BackupCheckResult>>({});
  const [checkErrors, setCheckErrors] = useState<Record<string, string>>({});

  const fetchData = useCallback(async () => ({ value: await api<BackupsData>("/api/admin/backups"), now: Date.now() }), []);

  const load = useCallback(async () => {
    try {
      setData(await fetchData());
      setError(null);
    } catch (err) {
      setError(message(err, "Could not load backups."));
    }
  }, [fetchData]);

  useEffect(() => {
    let alive = true;
    fetchData()
      .then((next) => {
        if (alive) setData(next);
      })
      .catch((err: unknown) => {
        if (alive) setError(message(err, "Could not load backups."));
      });
    return () => {
      alive = false;
    };
  }, [fetchData]);

  async function run() {
    setRunning(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api<ManualRun>("/api/admin/backups", { method: "POST" });
      if ("running" in res) setNotice({ tone: "warning", text: "Another backup is already being made. Reload in a minute." });
      else if (!res.result.ok) setError(`${res.result.error ?? "The backup failed"}. Check the server log and the free disk space.`);
      else if (!res.result.remoteOk) setNotice({ tone: "warning", text: `The backup is saved on this server, but the off-site copy failed. ${res.result.error ?? "Check the server log"}.` });
      else setNotice({ tone: "success", text: "Backup saved. Check it to be sure it can be restored." });
      await load();
    } catch (err) {
      setError(message(err, "Could not start the backup."));
    } finally {
      setRunning(false);
    }
  }

  async function check(id: string) {
    setCheckingId(id);
    setCheckErrors((current) => without(current, id));
    setChecks((current) => without(current, id));
    try {
      const res = await api<{ check: BackupCheckResult }>(`/api/admin/backups/${encodeURIComponent(id)}/check`, { method: "POST" });
      setChecks((current) => ({ ...current, [id]: res.check }));
      await load();
    } catch (err) {
      setCheckErrors((current) => ({ ...current, [id]: message(err, "Could not check this backup.") }));
    } finally {
      setCheckingId(null);
    }
  }

  return (
    <div className="motion-enter">
      <PageHeader
        title="Backups"
        description="Save Egg's database, and prove that a backup can be restored before you need it."
        actions={
          <Link href="/admin" className={buttonVariants({ variant: "ghost" })}>
            Administration
          </Link>
        }
      />
      <div className="space-y-6">
        {error ? (
          <Alert
            tone="error"
            role="alert"
            action={data ? undefined : <Button type="button" variant="outline" size="sm" onClick={() => void load()}>Try again</Button>}
          >
            {error}
          </Alert>
        ) : null}
        {notice ? <Alert tone={notice.tone} role="status">{notice.text}</Alert> : null}
        {data ? (
          <BackupsView
            data={data.value}
            now={data.now}
            running={running}
            onRun={() => void run()}
            checkingId={checkingId}
            checks={checks}
            checkErrors={checkErrors}
            onCheck={(id) => void check(id)}
          />
        ) : error ? null : (
          <p role="status" className="text-muted-foreground">Loading backups…</p>
        )}
      </div>
    </div>
  );
}
