"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { ArrowUpRightIcon, HardDrivesIcon, MagnifyingGlassIcon } from "@phosphor-icons/react";
import { runtimeLabel } from "@/components/hosting-options";
import { useResetAfterLeaving } from "@/components/kept-page-state";
import { filterTemplates } from "@/components/template-choices";
import {
  TemplateDeployForm,
  type ExistingProject,
  type TemplateCard,
  type TemplateServer,
} from "@/components/template-deploy-form";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";

/** The starter catalog: search it, pick one, and deploy it. */
export function TemplatesView({
  templates,
  servers,
  projects,
}: {
  /** Raw runtime ids: the labels come from client code, so the server page cannot make them. */
  templates: (Omit<TemplateCard, "runtimeName"> & { runtime: string })[];
  servers: TemplateServer[];
  projects: ExistingProject[];
}) {
  const [query, setQuery] = useState("");
  // Kept after closing, so the dialog still has its content while it fades out.
  const [picked, setPicked] = useState<TemplateCard | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  // This page is kept after a deploy starts: coming back must show the catalog, not a busy dialog.
  const leaving = useResetAfterLeaving(() => {
    setOpen(false);
    setBusy(false);
    setPicked(null);
  });
  const cards: TemplateCard[] = templates.map((t) => ({ ...t, runtimeName: runtimeLabel(t.runtime) }));
  const shown = filterTemplates(cards, query);

  return (
    <>
      {servers.length === 0 ? (
        <Alert
          tone="info"
          title="Connect a server first"
          className="mb-6 max-sm:flex-wrap"
          action={<Button render={<Link href="/connect" />}>Connect a server</Button>}
        >
          Templates are deployed to your Nest container.
        </Alert>
      ) : null}

      <div className="relative max-w-[360px]">
        <label htmlFor="template-search" className="sr-only">
          Search templates
        </label>
        <MagnifyingGlassIcon
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          ref={searchRef}
          id="template-search"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search by name or language"
          autoComplete="off"
          className="pl-8"
        />
      </div>
      <p role="status" className="sr-only">
        {query.trim() ? `${shown.length} ${shown.length === 1 ? "template" : "templates"} found` : ""}
      </p>

      {shown.length === 0 ? (
        <EmptyState
          className="mt-4"
          icon={<MagnifyingGlassIcon />}
          title="No templates match"
          description="Try another word, or import your own repository."
          action={
            <>
              <Button
                variant="outline"
                onClick={() => {
                  setQuery("");
                  searchRef.current?.focus();
                }}
              >
                Clear search
              </Button>
              <Button render={<Link href="/new" />}>Import a repository</Button>
            </>
          }
        />
      ) : (
        <ul className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {shown.map((template) => (
            <li key={template.slug} className="flex min-w-0 flex-col rounded-lg bg-card p-4 shadow-border-small">
              <div className="flex items-start justify-between gap-3">
                <h2 className="min-w-0 text-body-lg font-semibold">{template.name}</h2>
                <Badge variant="secondary">{template.runtimeName}</Badge>
              </div>
              <p className="mt-1 flex-1 text-muted-foreground">{template.description}</p>
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
                <a
                  href={template.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="touch-target link inline-flex min-h-8 items-center gap-1 text-label"
                >
                  Source<span className="sr-only"> of {template.name} (opens in a new tab)</span>
                  <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
                </a>
                {servers.length > 0 ? (
                  <Button
                    variant="outline"
                    aria-haspopup="dialog"
                    onClick={() => {
                      setPicked(template);
                      setOpen(true);
                    }}
                  >
                    Use template<span className="sr-only">: {template.name}</span>
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}

      <p className="mt-6 flex flex-wrap items-center gap-x-1.5 text-label text-muted-foreground">
        <HardDrivesIcon aria-hidden="true" className="size-4 shrink-0" />
        Have your own code?
        <Link href="/new" className="touch-target link inline-flex min-h-8 items-center font-medium">
          Import a Git repository
        </Link>
      </p>

      <Dialog
        open={open}
        onOpenChange={(next) => {
          // Closing halfway would hide whether the project was created.
          if (!busy) setOpen(next);
        }}
      >
        <DialogContent>
          {picked ? (
            <TemplateDeployForm
              key={picked.slug}
              template={picked}
              servers={servers}
              projects={projects}
              busy={busy}
              onBusyChange={setBusy}
              onDeployed={leaving}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
