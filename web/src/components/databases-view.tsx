"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { DatabaseIcon, HardDrivesIcon } from "@phosphor-icons/react";
import { api } from "@/components/api";
import type { TargetCapabilities } from "@/components/hosting-options";
import { Stagger } from "@/components/motion/stagger";
import { Label } from "@/components/settings-ui";
import { StatusIndicator } from "@/components/status-dot";
import { AdvancedSection } from "@/components/ui/advanced-section";
import { Alert } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { serverAddress } from "@/lib/site";
import { cn } from "@/lib/utils";
import type { DatabaseView } from "@/server/databases";

type Engine = "postgres" | "redis";
type Server = { id: string; host: string; nestUsername: string };
type Project = { id: string; name: string; slug: string; serverId: string };

export const ENGINE_LABEL: Record<Engine, string> = { postgres: "Postgres", redis: "Redis" };
const ENGINE_HINT: Record<Engine, string> = {
  postgres: "A SQL database for your app's data.",
  redis: "Fast key-value storage for caches, sessions and queues.",
};
const DEFAULT_VARIABLE: Record<Engine, string> = { postgres: "DATABASE_URL", redis: "REDIS_URL" };
const VERSIONS: Record<Engine, string[]> = { postgres: ["17", "16"], redis: ["7.4"] };
const HOURS = Array.from({ length: 24 }, (_, h) => h);

export function databaseStatus(d: Pick<DatabaseView, "state">): { label: string; tone: "ready" | "building" | "error" | "neutral" } {
  if (d.state === "running") return { label: "Running", tone: "ready" };
  if (d.state === "creating") return { label: "Starting", tone: "building" };
  if (d.state === "failed") return { label: "Failed", tone: "error" };
  return { label: "Stopped", tone: "neutral" };
}

export const hourLabel = (h: number) => `${String(h).padStart(2, "0")}:00 UTC`;

/** Whether a server can run a database, from the same capability check the project screens use. */
function useComposeCheck(serverId: string) {
  const [state, setState] = useState<{ serverId: string; ok: boolean; reason: string | null } | null>(null);
  useEffect(() => {
    if (!serverId) return;
    let live = true;
    api<TargetCapabilities>(`/api/servers/${serverId}/capabilities`)
      .then((c) => { if (live) setState({ serverId, ok: c.docker.composeAvailable, reason: c.docker.reason }); })
      .catch((e) => { if (live) setState({ serverId, ok: false, reason: e instanceof Error ? e.message : "The server could not be checked." }); });
    return () => { live = false; };
  }, [serverId]);
  return state?.serverId === serverId ? state : null;
}

export function DatabasesView({
  initial,
  servers,
  projects,
  preselectProject,
}: {
  initial: DatabaseView[];
  servers: Server[];
  projects: Project[];
  /** From a project's settings: open the form with that app chosen. */
  preselectProject?: string | null;
}) {
  const router = useRouter();
  const preset = projects.find((p) => p.id === preselectProject);
  const [engine, setEngine] = useState<Engine>("postgres");
  const [serverId, setServerId] = useState(preset?.serverId ?? servers[0]?.id ?? "");
  const [projectId, setProjectId] = useState(preset?.id ?? "");
  const [name, setName] = useState("");
  const [version, setVersion] = useState("");
  const [variable, setVariable] = useState("");
  const [port, setPort] = useState("");
  const [hour, setHour] = useState("3");
  const [keep, setKeep] = useState("7");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; advanced: boolean } | null>(null);
  const [created, setCreated] = useState<DatabaseView | null>(null);
  const check = useComposeCheck(serverId);

  const appsHere = projects.filter((p) => p.serverId === serverId);
  const portOk = port.trim() === "" || (Number.isInteger(Number(port)) && Number(port) >= 1024 && Number(port) <= 65535);
  const keepOk = Number.isInteger(Number(keep)) && Number(keep) >= 1 && Number(keep) <= 30;
  const summary = [
    version ? `${ENGINE_LABEL[engine]} ${version}` : `newest ${ENGINE_LABEL[engine]}`,
    variable.trim() || DEFAULT_VARIABLE[engine],
    hour === "off" ? "no scheduled dumps" : `dumps daily at ${hourLabel(Number(hour))}, keeps ${keep}`,
  ].join(" · ");

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (!portOk || !keepOk) {
      setError({ text: !portOk ? "The port must be a number from 1024 to 65535." : "Keep between 1 and 30 dumps.", advanced: true });
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const res = await api<{ database: DatabaseView }>("/api/databases", {
        body: {
          serverId,
          engine,
          ...(projectId ? { projectId } : {}),
          ...(name.trim() ? { name: name.trim() } : {}),
          ...(version ? { version } : {}),
          ...(variable.trim() ? { envName: variable.trim() } : {}),
          ...(port.trim() ? { hostPort: Number(port) } : {}),
          backupHour: hour === "off" ? null : Number(hour),
          backupKeep: Number(keep),
        },
      });
      setCreated(res.database);
      setName("");
      setPort("");
      router.refresh();
    } catch (err) {
      const text = err instanceof Error ? err.message : "The database could not be created.";
      setError({ text, advanced: /name|port|variable|version/i.test(text) });
    } finally {
      setBusy(false);
    }
  }

  if (servers.length === 0) {
    return (
      <EmptyState
        icon={<HardDrivesIcon />}
        title="Connect a server first"
        description="A database runs on one of your servers, next to your apps."
        action={<Link href="/connect" className={cn(buttonVariants())}>Connect a server</Link>}
      />
    );
  }

  return (
    <div className="space-y-6">
      <form onSubmit={create} aria-labelledby="db-new-heading" className="rounded-lg bg-card shadow-border-small" noValidate>
        <div className="space-y-4 p-4">
          <h2 id="db-new-heading" className="text-title-2">Add a database</h2>
          <div className="grid gap-4 md:grid-cols-3">
            <div>
              <Label htmlFor="db-engine">Kind</Label>
              <NativeSelect id="db-engine" value={engine} onChange={(e) => { setEngine(e.target.value as Engine); setVersion(""); }} aria-describedby="db-engine-help">
                <option value="postgres">Postgres</option>
                <option value="redis">Redis</option>
              </NativeSelect>
              <p id="db-engine-help" className="mt-1.5 text-label text-muted-foreground">{ENGINE_HINT[engine]}</p>
            </div>
            <div>
              <Label htmlFor="db-server">Server</Label>
              <NativeSelect id="db-server" value={serverId} onChange={(e) => { setServerId(e.target.value); setProjectId(""); }} aria-describedby="db-server-help">
                {servers.map((s) => <option key={s.id} value={s.id}>{serverAddress(s)}</option>)}
              </NativeSelect>
              <p id="db-server-help" className="mt-1.5 text-label text-muted-foreground">
                {check === null ? "Checking that Docker Compose works here…" : check.ok ? "Docker Compose works here." : "This server cannot run databases yet."}
              </p>
            </div>
            <div>
              <Label htmlFor="db-app">Connect to app</Label>
              <NativeSelect id="db-app" value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-describedby="db-app-help">
                <option value="">None for now</option>
                {appsHere.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </NativeSelect>
              <p id="db-app-help" className="mt-1.5 text-label text-muted-foreground">
                The app gets {variable.trim() || DEFAULT_VARIABLE[engine]} at its next deploy. No copying passwords.
              </p>
            </div>
          </div>

          {check && !check.ok ? (
            <Alert tone="warning" title="Databases need Docker Compose on the server">
              {check.reason ?? "Docker could not be verified on this server."}
              {check.reason?.includes("Connect page") ? <> <Link href="/connect" className="link">Open Connect</Link></> : null}
            </Alert>
          ) : null}

          <AdvancedSection summary={summary} forceOpen={Boolean(error?.advanced)}>
            <div className="grid gap-4 px-4 pb-4 sm:grid-cols-2 md:grid-cols-3">
              <div>
                <Label htmlFor="db-name">Name</Label>
                <Input id="db-name" value={name} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="Named after the app" autoComplete="off" spellCheck={false} className="font-mono" />
              </div>
              <div>
                <Label htmlFor="db-version">Version</Label>
                <NativeSelect id="db-version" value={version} onChange={(e) => setVersion(e.target.value)}>
                  <option value="">Newest ({VERSIONS[engine][0]})</option>
                  {VERSIONS[engine].map((v) => <option key={v} value={v}>{ENGINE_LABEL[engine]} {v}</option>)}
                </NativeSelect>
              </div>
              <div>
                <Label htmlFor="db-variable">Variable name</Label>
                <Input id="db-variable" value={variable} onChange={(e) => setVariable(e.target.value.toUpperCase())} placeholder={DEFAULT_VARIABLE[engine]} autoComplete="off" spellCheck={false} className="font-mono" />
              </div>
              <div>
                <Label htmlFor="db-port">Port on the server</Label>
                <Input id="db-port" value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" placeholder="Picked for you" className="font-mono" aria-invalid={!portOk || undefined} aria-describedby="db-port-help" />
                <p id="db-port-help" className="mt-1.5 text-label text-muted-foreground">On 127.0.0.1 only. Never public.</p>
              </div>
              <div>
                <Label htmlFor="db-hour">Daily dump</Label>
                <NativeSelect id="db-hour" value={hour} onChange={(e) => setHour(e.target.value)}>
                  {HOURS.map((h) => <option key={h} value={String(h)}>At {hourLabel(h)}</option>)}
                  <option value="off">Off: only when I press Back up</option>
                </NativeSelect>
              </div>
              <div>
                <Label htmlFor="db-keep">Dumps to keep</Label>
                <Input id="db-keep" value={keep} onChange={(e) => setKeep(e.target.value)} inputMode="numeric" className="w-24 font-mono" aria-invalid={!keepOk || undefined} />
              </div>
            </div>
          </AdvancedSection>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-b-lg border-t bg-background-subtle px-4 py-3">
          <p role={error ? "alert" : undefined} className={cn("max-w-[70ch] text-label", error ? "text-destructive" : "text-muted-foreground")}>
            {error?.text ?? "One container on your server, with its own volume and daily dumps on the same server. No replicas, no failover and no point-in-time restore."}
          </p>
          <Button type="submit" loading={busy} disabled={check?.ok !== true}>
            {busy ? "Creating… this can take a minute" : `Create ${ENGINE_LABEL[engine]}`}
          </Button>
        </div>
      </form>

      {created ? (
        <Alert tone="success" role="status" title={`${created.name} is running`}>
          {created.projectSlug ? (
            <>
              Deploy <Link href={`/projects/${created.projectSlug}`} className="link">{created.projectName}</Link> so it
              receives <span className="font-mono">{created.envName}</span>.
            </>
          ) : (
            <>Open it to connect an app, or to see how to reach it from your server.</>
          )}{" "}
          <Link href={`/databases/${created.id}`} className="link">Open {created.name}</Link>
        </Alert>
      ) : null}

      {initial.length === 0 ? (
        <EmptyState
          icon={<DatabaseIcon />}
          title="No databases yet"
          description="Pick Postgres or Redis above and the app that should use it. Egg makes the password and hands the app its connection URL."
        />
      ) : (
        <Stagger as="ul" className="hairline-y overflow-hidden rounded-lg bg-card shadow-border-small">
          {initial.map((d) => {
            const s = databaseStatus(d);
            return (
              <li key={d.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3">
                <div className="min-w-0">
                  <Link href={`/databases/${d.id}`} className="truncate font-medium tracking-[-0.02em] hover:underline">
                    {d.name}
                  </Link>
                  <p className="text-label text-muted-foreground">
                    {ENGINE_LABEL[d.engine]} {d.version} ·{" "}
                    {d.projectName ? <>{d.projectName} gets <span className="font-mono">{d.envName}</span></> : "not connected to an app"}
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  <span className="text-label"><StatusIndicator tone={s.tone} label={s.label} /></span>
                  <Link href={`/databases/${d.id}`} className={cn(buttonVariants({ variant: "outline", size: "sm" }))}>
                    Manage<span className="sr-only"> {d.name}</span>
                  </Link>
                </div>
              </li>
            );
          })}
        </Stagger>
      )}
    </div>
  );
}
