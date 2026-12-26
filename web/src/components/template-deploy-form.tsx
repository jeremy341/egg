"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { RocketLaunchIcon } from "@phosphor-icons/react";
import { api } from "@/components/api";
import { ProjectConflicts } from "@/components/project-conflicts";
import { isValidPort, isValidProjectName, suggestName, suggestPort } from "@/components/template-choices";
import { AdvancedSection } from "@/components/ui/advanced-section";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DialogClose, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { serverAddress } from "@/lib/site";
import type { Conflict } from "@/server/adoption";
import type { buildTemplateProjectInput } from "@/server/api-v1-templates";

export type TemplateCard = {
  slug: string;
  name: string;
  description: string;
  runtimeName: string;
  sourceName: string;
  sourceUrl: string;
  /** The project this template creates, mapped on the server. The form sets server, name and port. */
  project: ReturnType<typeof buildTemplateProjectInput>;
  port: number;
};

export type TemplateServer = { id: string; host: string; nestUsername: string };
export type ExistingProject = { slug: string; serverId: string; listenPort: number | null };

const labelClass = "mb-1.5 block text-label text-muted-foreground";

/** Choose a server and a name, then create the project and start its first deploy. */
export function TemplateDeployForm({
  template,
  servers,
  projects,
  busy,
  onBusyChange,
  onDeployed,
}: {
  template: TemplateCard;
  servers: TemplateServer[];
  projects: ExistingProject[];
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  /** The deploy started and the page is about to move to it. */
  onDeployed?: () => void;
}) {
  const router = useRouter();
  const [serverId, setServerId] = useState(servers[0]?.id ?? "");
  /** Null until the person types their own, so the suggestion can follow the chosen server. */
  const [typedName, setTypedName] = useState<string | null>(null);
  const [typedPort, setTypedPort] = useState<string | null>(null);
  /** Once the port matters, its section stays open so it does not fold away mid-edit. */
  const [revealPort, setRevealPort] = useState(false);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** Set once the project exists, so a retry only deploys and never creates it twice. */
  const [created, setCreated] = useState<{ id: string; slug: string } | null>(null);

  const name = typedName ?? suggestName(template.slug, new Set(projects.map((p) => p.slug)));
  const port =
    typedPort ??
    String(
      suggestPort(
        template.port,
        new Set(projects.flatMap((p) => (p.serverId === serverId && p.listenPort !== null ? [p.listenPort] : []))),
      ),
    );
  const nameOk = isValidProjectName(name);
  const portOk = port.trim() !== "" && isValidPort(Number(port));
  const locked = busy || created !== null;

  /** A changed choice makes the last check and its message out of date. */
  function change(apply: () => void) {
    apply();
    setConflicts([]);
    setError(null);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!created && (!nameOk || !portOk)) {
      if (!portOk) setRevealPort(true);
      document.getElementById(nameOk ? "template-port" : "template-name")?.focus();
      return;
    }
    setError(null);
    setConflicts([]);
    onBusyChange(true);

    let project = created;
    try {
      if (!project) {
        // Look at the container first, so a taken port is found before a project exists.
        // A failed look does not block: the deploy checks again before it changes anything.
        const found = await api<{ conflicts: Conflict[] }>("/api/projects/conflicts", {
          body: { serverId, slug: name, port: Number(port) },
        }).then((r) => r.conflicts, () => []);
        if (found.some((c) => c.blocking)) {
          setConflicts(found);
          setRevealPort(true);
          onBusyChange(false);
          return;
        }
        const result = await api<{ project: { id: string; slug: string } }>("/api/projects", {
          body: { ...template.project, serverId, name, slug: name, port: Number(port) },
        });
        project = result.project;
        setCreated(project);
        // Hold what was sent: the refreshed project list would otherwise move the suggestions on.
        setTypedName(name);
        setTypedPort(port);
        router.refresh();
      }
      const { deployment } = await api<{ deployment: { id: string } }>(`/api/projects/${project.id}/deploy`, {
        body: {},
      });
      // Stays busy until the deployment page replaces this one.
      onDeployed?.();
      router.push(`/projects/${project.slug}/deployments/${deployment.id}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : "Something went wrong.";
      setError(project ? `The project was created, but the deploy did not start: ${message}` : message);
      // Another person's project can hold the port: show the field that needs changing.
      if (!project && /\bport\b/i.test(message)) setRevealPort(true);
      onBusyChange(false);
    }
  }

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="flex min-h-0 flex-col">
      <div className="min-h-0 space-y-4 overflow-y-auto p-5">
        <div>
          <DialogTitle>Deploy {template.name}</DialogTitle>
          <DialogDescription className="mt-1">
            Egg creates a project from <span className="break-all font-mono text-[13px]">{template.sourceName}</span> and
            starts the first deploy.
          </DialogDescription>
        </div>

        <div>
          <label htmlFor="template-server" className={labelClass}>
            Server
          </label>
          <NativeSelect
            id="template-server"
            value={serverId}
            disabled={locked}
            onChange={(e) => change(() => setServerId(e.target.value))}
          >
            {servers.map((s) => (
              <option key={s.id} value={s.id}>
                {serverAddress(s)}
              </option>
            ))}
          </NativeSelect>
        </div>

        <div>
          <label htmlFor="template-name" className={labelClass}>
            Project name
          </label>
          <Input
            id="template-name"
            value={name}
            readOnly={busy}
            disabled={created !== null}
            onChange={(e) => change(() => setTypedName(e.target.value.toLowerCase()))}
            aria-invalid={!nameOk}
            aria-describedby="template-name-help"
            autoComplete="off"
            spellCheck={false}
          />
          <p id="template-name-help" className={nameOk ? "mt-1.5 text-label text-muted-foreground" : "mt-1.5 text-label text-destructive"}>
            Use up to 40 lowercase letters, numbers and hyphens. Start and end with a letter or number.
          </p>
        </div>

        <AdvancedSection summary={`Port ${port || "not set"}`} forceOpen={revealPort}>
          <label htmlFor="template-port" className={labelClass}>
            Port your app listens on
          </label>
          <Input
            id="template-port"
            inputMode="numeric"
            value={port}
            readOnly={busy}
            disabled={created !== null}
            onChange={(e) => {
              setRevealPort(true);
              change(() => setTypedPort(e.target.value));
            }}
            aria-invalid={!portOk}
            aria-describedby="template-port-help"
            className="font-mono"
          />
          <p id="template-port-help" className={portOk ? "mt-1.5 text-label text-muted-foreground" : "mt-1.5 text-label text-destructive"}>
            Use a port from 1024 to 19999 or 30000 to 65535.
          </p>
        </AdvancedSection>

        <div role="alert" className="empty:hidden">
          {conflicts.length > 0 ? (
            <>
              <ProjectConflicts conflicts={conflicts} />
              <p className="mt-2 text-sm">Change the server, name or port, then try again. Nothing was created.</p>
            </>
          ) : null}
        </div>

        {error ? (
          <Alert tone="error" role="alert">
            <p>{error}</p>
            {created ? (
              <p>
                <Link href={`/projects/${created.slug}`} className="touch-target link inline-flex min-h-10 items-center">
                  Open the project
                </Link>
              </p>
            ) : null}
          </Alert>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t p-4">
        <DialogClose render={<Button type="button" variant="outline" disabled={busy} />}>
          {created ? "Close" : "Cancel"}
        </DialogClose>
        <Button type="submit" loading={busy} focusableWhenDisabled>
          <RocketLaunchIcon aria-hidden="true" />
          {busy ? "Starting deployment…" : created ? "Try the deploy again" : "Create and deploy"}
        </Button>
      </div>
    </form>
  );
}
