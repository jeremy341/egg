"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { api, apiErrorCode } from "@/components/api";
import { Card, Label } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** How many signed-in browsers show before "Show all". */
const SESSIONS_SHOWN = 5;

export type SessionItem = {
  handle: string;
  label: string;
  started: string;
  lastUsed: string;
  expires: string;
  current: boolean;
  freshlyAuthenticated: boolean;
};

/** Browser sessions and account deletion. The profile itself comes from Hack Club and is read-only. */
export function AccountView({ name, sessions }: { name: string; sessions: SessionItem[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState("");
  const [showAll, setShowAll] = useState(false);
  const others = sessions.filter((s) => !s.current);
  const visible = showAll ? sessions : sessions.slice(0, SESSIONS_SHOWN);

  async function revoke(handle: string) {
    setBusy(handle);
    setError(null);
    try {
      await api(`/api/account/sessions/${encodeURIComponent(handle)}`, { method: "DELETE" });
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not sign that browser out");
    } finally {
      setBusy(null);
    }
  }

  async function revokeAll() {
    setBusy("all");
    setError(null);
    try {
      await api("/api/account/sessions", { method: "DELETE" });
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not sign the others out");
    } finally {
      setBusy(null);
    }
  }

  async function downloadData() {
    setBusy("export");
    setExportError(null);
    try {
      const response = await fetch("/api/account/export", {
        headers: { accept: "application/json" },
        credentials: "same-origin",
      });
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);
        const message = body !== null && typeof body === "object" && "error" in body
          ? (body.error as { message?: unknown } | null)?.message
          : null;
        throw new Error(typeof message === "string" ? message : "Could not download your data");
      }

      const blob = await response.blob();
      const href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = "egg-account-data.json";
      link.hidden = true;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(href), 1_000);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : "Could not download your data");
    } finally {
      setBusy(null);
    }
  }

  async function destroy() {
    setBusy("delete");
    setDeleteError(null);
    try {
      await api("/api/account", { method: "DELETE", body: { confirm } });
      router.push("/");
      router.refresh();
    } catch (err) {
      if (apiErrorCode(err) === "reauth_required") {
        router.push(`/account/confirm?next=${encodeURIComponent("/account#delete-account-heading")}`);
        return;
      }
      setDeleteError(err instanceof Error ? err.message : "Could not delete the account");
      setBusy(null);
    }
  }

  const canDelete = confirm.trim() === name;

  return (
    <div className="space-y-6">
      <Card
        id="sessions-heading"
        title="Where you are signed in"
        description="Anywhere you are signed in to Egg. Sign out any you do not recognise."
      >
        <ul className="hairline-y overflow-hidden rounded-md shadow-border-base">
          {visible.map((s) => (
            <li key={s.handle} className="flex items-center justify-between gap-3 px-3 py-2.5">
              <div className="min-w-0">
                <p className="flex min-w-0 items-center gap-2 font-medium">
                  <span className="truncate">{s.label}</span>
                  {s.current ? <Badge variant="outline">This browser</Badge> : null}
                  {s.freshlyAuthenticated ? <Badge variant="outline">Fresh sign-in</Badge> : null}
                </p>
                <p className="text-label text-muted-foreground">
                  Signed in {s.started} · Last used {s.lastUsed} · Expires {s.expires}
                </p>
              </div>
              {s.current ? null : (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy !== null}
                  loading={busy === s.handle}
                  onClick={() => void revoke(s.handle)}
                >
                  {busy === s.handle ? "Signing out…" : "Sign out"}
                </Button>
              )}
            </li>
          ))}
        </ul>
        {sessions.length > SESSIONS_SHOWN ? (
          <Button
            variant="ghost"
            size="sm"
            className="mt-2"
            aria-expanded={showAll}
            onClick={() => setShowAll((v) => !v)}
          >
            {showAll ? "Show fewer" : `Show all ${sessions.length}`}
          </Button>
        ) : null}
        {others.length > 0 ? (
          <div className="mt-4">
            <Button
              variant="outline"
              disabled={busy !== null}
              loading={busy === "all"}
              onClick={() => void revokeAll()}
            >
              {busy === "all" ? "Signing out…" : "Sign out everywhere else"}
            </Button>
          </div>
        ) : null}
        {error ? (
          <Alert tone="error" role="alert" className="mt-3">
            {error}
          </Alert>
        ) : null}
      </Card>

      <Card
        id="account-export-heading"
        title="Your data"
        description="Download a JSON copy of your Egg account records. Secret values, key material and hashes are left out; notification destinations are masked."
        footer={
          <>
            {exportError ? (
              <p role="alert" className="min-w-0 text-label text-foreground">
                {exportError}
              </p>
            ) : null}
            <Button
              variant="outline"
              disabled={busy !== null}
              loading={busy === "export"}
              onClick={() => void downloadData()}
              className="ml-auto"
            >
              {busy === "export" ? "Preparing download…" : "Download my data"}
            </Button>
          </>
        }
      >
        <p className="text-label text-muted-foreground">
          Egg asks you to confirm your sign-in again if it was more than five minutes ago.
        </p>
      </Card>

      <Card
        id="delete-account-heading"
        title="Delete account"
        description="Removes your projects, servers, domains, keys and history from Egg. Apps and databases on your container keep running, but nothing manages them, and saved database passwords are lost. Delete the SSH key in your Nest dashboard too."
        tone="danger"
        footer={
          <>
            {deleteError ? (
              <p role="alert" className="min-w-0 text-label text-foreground">
                {deleteError}
              </p>
            ) : null}
            <Button
              variant={canDelete ? "destructive-solid" : "destructive"}
              disabled={!canDelete || busy !== null}
              loading={busy === "delete"}
              onClick={() => void destroy()}
              className="ml-auto"
            >
              {busy === "delete" ? "Deleting…" : "Delete account"}
            </Button>
          </>
        }
      >
        <p className="mb-3 text-label text-muted-foreground">
          Egg asks you to confirm your sign-in again if it was more than five minutes ago.
        </p>
        <Label htmlFor="del-account">
          Type <span className="font-mono text-foreground">{name}</span> to confirm
        </Label>
        <Input
          id="del-account"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          autoComplete="off"
        />
      </Card>
    </div>
  );
}
