"use client";

import { useEffect, useId, useState } from "react";
import { api, apiErrorCode } from "@/components/api";
import { Card, Label } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { toast } from "@/components/ui/toast";

type Level = "admin" | "edit" | "view" | "none";
type Change = { userId: string; name: string; before: Level; after: Level };
export type MovePreviewView = {
  toOrgId: string | null;
  losing: Change[];
  gaining: Change[];
  /** Ids of the people whose project role is deleted. Absent in older replies. */
  removedRoles?: string[];
  digest: string;
};
type MoveReply = { move: { actorAccess: Level } };
type Destination = { orgId: string | null; name: string };
type Places = { current: Destination; destinations: Destination[] };

const LEVEL: Record<Level, string> = {
  admin: "full access",
  edit: "can edit",
  view: "can view",
  none: "no access",
};

/** The select value for "no organization". Organization ids are hex, so this can never be one. */
const PERSONAL = "personal";
const valueOf = (d: Destination) => d.orgId ?? PERSONAL;

function Changes({ title, list }: { title: string; list: Change[] }) {
  return (
    <div>
      <p className="font-medium">{title}</p>
      <ul className="mt-1 max-h-40 list-disc space-y-0.5 overflow-y-auto pl-4 text-muted-foreground">
        {list.map((c) => (
          <li key={c.userId} className="break-words">
            {c.name}: {LEVEL[c.before]} to {LEVEL[c.after]}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What the move does to people's access, in words. Shown before anything changes. */
export function MoveSummary({ preview, destination }: { preview: MovePreviewView; destination: string }) {
  const { losing, gaining } = preview;
  const removed = preview.removedRoles?.length ?? 0;
  return (
    <div className="mt-4 space-y-3 text-[13px]">
      {gaining.length > 0 ? <Changes title="Gets more access" list={gaining} /> : null}
      {losing.length > 0 ? <Changes title="Loses access" list={losing} /> : null}
      {gaining.length === 0 && losing.length === 0 ? <p>Nobody’s access changes.</p> : null}
      {gaining.length > 0 ? (
        <p className="text-muted-foreground">
          Full access includes changing settings and environment variables, and reading variables that are not marked secret.
        </p>
      ) : null}
      <p className="text-muted-foreground">
        {preview.toOrgId === null
          ? "Current members with a role on this project keep it."
          : removed > 0
            ? `${removed} project ${removed === 1 ? "role" : "roles"} held by people outside ${destination} ${removed === 1 ? "is" : "are"} removed for good.`
            : `Project roles held by people outside ${destination} are removed for good.`}{" "}
        The owner, the server and the running app stay the same.
      </p>
    </div>
  );
}

/** Pick a destination, read what changes, then confirm. The server recomputes all of it and refuses a stale review. */
export function MoveProjectControl({
  projectId,
  projectName,
  onMoved,
}: {
  projectId: string;
  projectName: string;
  /** `access` is what the person who moved it can still do: "none" means the project is no longer theirs to open. */
  onMoved: (access: Level) => void;
}) {
  const selectId = useId();
  const url = `/api/projects/${encodeURIComponent(projectId)}/move`;
  const [places, setPlaces] = useState<Places | null>(null);
  const [target, setTarget] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [preview, setPreview] = useState<MovePreviewView | null>(null);
  const [open, setOpen] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The server says this person may not move the project. That is not a fault, so it is plain text. */
  const [notAllowed, setNotAllowed] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<{ text: string; stale: boolean } | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const next = await api<Places>(url);
        if (!live) return;
        setPlaces(next);
        setTarget(next.destinations[0] ? valueOf(next.destinations[0]) : "");
      } catch (err) {
        if (!live) return;
        if (apiErrorCode(err) === "forbidden" && err instanceof Error) setNotAllowed(err.message);
        else setError(err instanceof Error ? err.message : "Could not load the places this project can move to.");
      }
    })();
    return () => {
      live = false;
    };
  }, [url, attempt]);

  const chosen = places?.destinations.find((d) => valueOf(d) === target) ?? null;

  async function loadPreview(to: Destination) {
    const res = await api<{ preview: MovePreviewView }>(`${url}/preview`, { body: { toOrgId: to.orgId } });
    setPreview(res.preview);
    setDialogError(null);
  }

  async function review() {
    if (!chosen) return;
    setReviewing(true);
    setError(null);
    try {
      await loadPreview(chosen);
      setOpen(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not check this move.");
    } finally {
      setReviewing(false);
    }
  }

  async function confirm() {
    if (!chosen || !preview) return;
    setMoving(true);
    setDialogError(null);
    try {
      const { move } = await api<MoveReply>(url, { body: { toOrgId: chosen.orgId, digest: preview.digest } });
      setOpen(false);
      toast.success(chosen.orgId === null ? `${projectName} is personal now` : `${projectName} moved to ${chosen.name}`);
      setAttempt((n) => n + 1);
      onMoved(move.actorAccess);
    } catch (err) {
      setDialogError({
        text: err instanceof Error ? err.message : "Could not move the project.",
        stale: apiErrorCode(err) === "conflict",
      });
    } finally {
      setMoving(false);
    }
  }

  /** Read the new access picture in place. Confirming again is a separate, deliberate press. */
  async function reviewAgain() {
    if (!chosen) return;
    setMoving(true);
    try {
      await loadPreview(chosen);
    } catch (err) {
      setDialogError({ text: err instanceof Error ? err.message : "Could not check this move.", stale: true });
    } finally {
      setMoving(false);
    }
  }

  return (
    <div className="space-y-3">
      {error ? (
        <Alert
          tone="error"
          role="alert"
          action={
            places ? undefined : (
              <Button variant="outline" size="sm" onClick={() => { setError(null); setAttempt((n) => n + 1); }}>
                Try again
              </Button>
            )
          }
        >
          {error}
        </Alert>
      ) : null}
      {notAllowed ? <p className="text-muted-foreground">{notAllowed}</p> : null}
      {!places && !error && !notAllowed ? <p role="status" className="text-muted-foreground">Loading…</p> : null}
      {places ? (
        <p>
          Now in <span className="font-medium">{places.current.name}</span>.
        </p>
      ) : null}
      {places && places.destinations.length === 0 ? (
        <p className="text-muted-foreground">
          There is nowhere to move it. You need to be an owner or admin of another organization, and the project’s owner must be a member of it.
        </p>
      ) : null}
      {places && places.destinations.length > 0 ? (
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-0 flex-1 max-sm:basis-full">
            <Label htmlFor={selectId}>Move to</Label>
            <NativeSelect id={selectId} value={target} disabled={reviewing} onChange={(e) => { setTarget(e.target.value); setError(null); }}>
              {places.destinations.map((d) => (
                <option key={valueOf(d)} value={valueOf(d)}>
                  {d.orgId === null ? "Personal (no organization)" : d.name}
                </option>
              ))}
            </NativeSelect>
          </div>
          <Button variant="outline" loading={reviewing} disabled={!chosen} onClick={() => void review()}>
            {reviewing ? "Checking…" : "Review move"}
          </Button>
        </div>
      ) : null}

      <AlertDialog open={open} onOpenChange={(next) => { if (!moving) setOpen(next); }}>
        <AlertDialogContent className="max-h-[calc(100dvh-32px)] overflow-y-auto">
          <AlertDialogTitle>
            {chosen?.orgId === null ? `Make ${projectName} personal?` : `Move ${projectName} to ${chosen?.name ?? ""}?`}
          </AlertDialogTitle>
          <AlertDialogDescription>Access changes as soon as you confirm.</AlertDialogDescription>
          {preview && chosen ? <MoveSummary preview={preview} destination={chosen.name} /> : null}
          {dialogError ? (
            <Alert tone="error" role="alert" className="mt-4">
              {dialogError.text}
            </Alert>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={moving} />}>Cancel</AlertDialogClose>
            {dialogError?.stale ? (
              <Button loading={moving} onClick={() => void reviewAgain()}>Review again</Button>
            ) : (
              <Button loading={moving} onClick={() => void confirm()}>{moving ? "Moving…" : "Move project"}</Button>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** The settings card around the move control. */
export function MoveProjectCard(props: { projectId: string; projectName: string; onMoved: (access: Level) => void }) {
  return (
    <Card
      id="move-heading"
      title="Move Project"
      description="Move this project to another organization, or make it personal. You review whose access changes first."
    >
      <MoveProjectControl {...props} />
    </Card>
  );
}
