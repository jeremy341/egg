"use client";

import { useEffect, useState } from "react";
import { api } from "@/components/api";
import { changedFields, mergeServerValues } from "@/components/kept-page-state";
import { Card, Label } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { MemberBudgetState } from "@/server/member-quotas";
import type { ProjectResourceLimits, ResourceLimits } from "@/server/project-limits";

type State = { limits: ProjectResourceLimits; budget: MemberBudgetState | null };
type Form = { cpu: string; memory: string };

const text = (value: number | null) => (value === null ? "" : String(value));
const toForm = ({ cpuCores, memoryLimitMb }: ResourceLimits): Form => ({ cpu: text(cpuCores), memory: text(memoryLimitMb) });
const toNumber = (value: string) => (value.trim() ? Number(value) : null);
const round = (cores: number) => Math.round(cores * 100) / 100;

/** One budgeted resource: what is reserved, and the most this project can have. */
function share(budget: number, reserved: number, saved: number | null, unit: string) {
  const own = saved ?? 0;
  const room = Math.max(0, round(budget - (reserved - own)));
  return `${reserved} of ${budget} ${unit} reserved, ${own} of it by this project. This project can have up to ${room} ${unit}.`;
}

/** The owner's budget in this organization. Nothing shows while there is none. */
export function BudgetNote({ limits, budget: state }: State) {
  if (!state) return null;
  const { budget, usage } = state;
  if (budget.cpuCores === null && budget.memoryLimitMb === null) return null;
  return (
    <Alert tone="note" title="Your budget in this organization">
      {budget.cpuCores !== null ? <p>CPU: {share(budget.cpuCores, usage.cpuCores, limits.cpuCores, "cores")}</p> : null}
      {budget.memoryLimitMb !== null ? <p>Memory: {share(budget.memoryLimitMb, usage.memoryLimitMb, limits.memoryLimitMb, "MB")}</p> : null}
      <p className="mt-1">A budgeted limit cannot be left empty, and production deploys are refused without it.</p>
    </Alert>
  );
}

/** Production CPU and memory limits, the same ones the API's resource-limits endpoints set. */
export function ResourceLimitsCard({ projectId }: { projectId: string }) {
  const url = `/api/projects/${projectId}/resource-limits`;
  const [state, setState] = useState<State | null>(null);
  const [fields, setFields] = useState<{ base: Form; form: Form }>({ base: { cpu: "", memory: "" }, form: { cpu: "", memory: "" } });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // Read again each time the page is shown, keeping what the person typed.
  useEffect(() => {
    let live = true;
    api<State>(url)
      .then((next) => {
        if (!live) return;
        setState(next);
        setFields((f) => mergeServerValues(f.form, f.base, f.base, toForm(next.limits)));
        setLoadError(null);
      })
      .catch((e: unknown) => { if (live) setLoadError(e instanceof Error ? e.message : "The limits could not be loaded."); });
    return () => { live = false; };
  }, [url, attempt]);

  const { base, form } = fields;
  const changes = changedFields(base, form);
  const changed = Object.keys(changes).length > 0;
  const edit = (next: Partial<Form>) => {
    setSaved(false);
    setFields((f) => ({ ...f, form: { ...f.form, ...next } }));
  };

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next = await api<State>(url, {
        method: "PUT",
        body: {
          ...(changes.cpu === undefined ? {} : { cpuCores: toNumber(changes.cpu) }),
          ...(changes.memory === undefined ? {} : { memoryLimitMb: toNumber(changes.memory) }),
        },
      });
      setState(next);
      setFields({ base: toForm(next.limits), form: toForm(next.limits) });
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the limits.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      id="limits-heading"
      title="Resource Limits"
      description="The most CPU and memory the production app may use. Leave a field empty for no limit. Previews are not affected."
      docsHref="/docs/projects#projects-resource-limits"
      docsTopic="resource limits"
      footer={
        <>
          <p role="status" className="text-label text-muted-foreground">
            {saved ? "Saved. It applies at the next production deploy." : "Changes apply at the next production deploy."}
          </p>
          <Button type="submit" form="limits-form" loading={busy} disabled={!state || !changed}>
            {busy ? "Saving…" : "Save limits"}
          </Button>
        </>
      }
    >
      {loadError ? (
        <Alert tone="error" role="alert" className="mb-4" action={<Button type="button" variant="outline" size="sm" onClick={() => setAttempt((n) => n + 1)}>Try again</Button>}>
          {loadError}
        </Alert>
      ) : null}
      <div className="space-y-4">
        {state ? <BudgetNote {...state} /> : null}
        {/* The ranges are the server's, from server/project-limits.ts. */}
        <form id="limits-form" onSubmit={save} className="grid gap-4 sm:grid-cols-2">
          <div>
            <Label htmlFor="limit-cpu-cores">CPU limit (cores)</Label>
            <Input id="limit-cpu-cores" type="number" inputMode="decimal" min="0.01" max="16" step="0.01" value={form.cpu} disabled={!state} onChange={(e) => edit({ cpu: e.target.value })} placeholder="No limit" />
          </div>
          <div>
            <Label htmlFor="limit-memory-mb">Memory limit (MB)</Label>
            <Input id="limit-memory-mb" type="number" inputMode="numeric" min="128" max="65536" step="1" value={form.memory} disabled={!state} onChange={(e) => edit({ memory: e.target.value })} placeholder="No limit" />
          </div>
        </form>
        {error ? <Alert tone="error" role="alert">{error}</Alert> : null}
      </div>
    </Card>
  );
}
