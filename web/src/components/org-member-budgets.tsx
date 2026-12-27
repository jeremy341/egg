"use client";

import { useEffect, useState } from "react";
import { api } from "@/components/api";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import type { MemberBudgetState } from "@/server/member-quotas";

type Member = { userId: string; name: string };

const text = (value: number | null) => (value === null ? "" : String(value));

/** One member's budget: the form for owners and admins, plain figures for the member. */
function Budget({ orgId, userId, editable }: { orgId: string; userId: string; editable: boolean }) {
  const url = `/api/orgs/${orgId}/members/${userId}/resource-quota`;
  const [state, setState] = useState<MemberBudgetState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cpu, setCpu] = useState("");
  const [memory, setMemory] = useState("");
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api<MemberBudgetState>(url)
      .then((d) => {
        if (!live) return;
        setState(d);
        setCpu(text(d.budget.cpuCores));
        setMemory(text(d.budget.memoryLimitMb));
        setLoadError(null);
      })
      .catch((e: unknown) => { if (live) setLoadError(e instanceof Error ? e.message : "The budget could not be loaded."); });
    return () => { live = false; };
  }, [url, version]);

  if (loadError) {
    return (
      <Alert tone="error" role="alert" action={<Button variant="outline" size="sm" onClick={() => setVersion((n) => n + 1)}>Try again</Button>}>
        {loadError}
      </Alert>
    );
  }
  if (!state) return <p className="text-sm text-muted-foreground">Loading the budget…</p>;
  const { budget, usage } = state;
  const changed = cpu.trim() !== text(budget.cpuCores) || memory.trim() !== text(budget.memoryLimitMb);
  const blocked = [
    budget.cpuCores !== null && usage.projectsWithoutCpuCeiling > 0 ? `${usage.projectsWithoutCpuCeiling} without a CPU limit` : null,
    budget.memoryLimitMb !== null && usage.projectsWithoutMemoryCeiling > 0 ? `${usage.projectsWithoutMemoryCeiling} without a memory limit` : null,
  ].filter(Boolean);

  async function save() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await api<MemberBudgetState>(url, {
        method: "PUT",
        body: { cpuCores: cpu.trim() ? Number(cpu) : null, memoryLimitMb: memory.trim() ? Number(memory) : null },
      });
      setState(next);
      setCpu(text(next.budget.cpuCores));
      setMemory(text(next.budget.memoryLimitMb));
      setNotice("Budget saved.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the budget.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-muted-foreground">CPU reserved</dt>
          <dd>{budget.cpuCores === null ? `${usage.cpuCores} cores, no budget` : `${usage.cpuCores} of ${budget.cpuCores} cores`}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Memory reserved</dt>
          <dd>{budget.memoryLimitMb === null ? `${usage.memoryLimitMb} MB, no budget` : `${usage.memoryLimitMb} of ${budget.memoryLimitMb} MB`}</dd>
        </div>
      </dl>
      <p className="text-sm text-muted-foreground">
        {usage.projects === 1 ? "1 project" : `${usage.projects} projects`} in this organization.
      </p>
      {blocked.length > 0 ? (
        <Alert tone="warning" title="Some projects cannot deploy">
          {blocked.join(", ")}. A project&apos;s owner sets its limits in that project&apos;s Settings, under Resource limits.
        </Alert>
      ) : null}
      {editable ? (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label className="grid gap-1.5 text-sm" htmlFor="budget-cpu">
            CPU budget (cores)
            <Input id="budget-cpu" type="number" inputMode="decimal" min="0.01" max="1024" step="0.01" value={cpu} onChange={(e) => setCpu(e.target.value)} placeholder="No budget" />
          </label>
          <label className="grid gap-1.5 text-sm" htmlFor="budget-memory">
            Memory budget (MB)
            <Input id="budget-memory" type="number" inputMode="numeric" min="128" max="1048576" step="1" value={memory} onChange={(e) => setMemory(e.target.value)} placeholder="No budget" />
          </label>
          <Button type="submit" loading={busy} disabled={!changed}>{busy ? "Saving…" : "Save budget"}</Button>
        </form>
      ) : null}
      {error ? <Alert tone="error" role="alert">{error}</Alert> : null}
      {notice ? <Alert tone="success" role="status">{notice}</Alert> : null}
    </div>
  );
}

/** CPU and memory budgets. Owners and admins pick any member; everyone else sees their own. */
export function OrgMemberBudgets({ orgId, myId, members, canManage }: { orgId: string; myId: string; members: Member[]; canManage: boolean }) {
  const [picked, setPicked] = useState(myId);
  // A removed member falls back to the viewer.
  const userId = members.some((m) => m.userId === picked) ? picked : myId;
  return (
    <section aria-labelledby="org-budgets" className="space-y-3">
      <div>
        <h2 id="org-budgets" className="text-title-2">{canManage ? "Member budgets" : "Your budget"}</h2>
        <p className="text-sm text-muted-foreground">
          A budget caps what one person&apos;s projects here may reserve in total. While it is set, each of those projects needs its own limit, and one without a limit cannot deploy.
          {canManage ? " Leave a field empty for no budget." : " Owners and admins set budgets."}
        </p>
      </div>
      {canManage ? (
        <label className="grid max-w-sm gap-1.5 text-sm" htmlFor="budget-member">
          Member
          <NativeSelect id="budget-member" value={userId} onChange={(e) => setPicked(e.target.value)}>
            {members.map((m) => (
              <option key={m.userId} value={m.userId}>{m.name}{m.userId === myId ? " (you)" : ""}</option>
            ))}
          </NativeSelect>
        </label>
      ) : null}
      <Budget key={userId} orgId={orgId} userId={userId} editable={canManage} />
    </section>
  );
}
