"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, apiErrorCode } from "@/components/api";
import { CopyField } from "@/components/copy-field";
import { LocalDateTime } from "@/components/local-time";
import { PageHeader } from "@/components/page-header";
import { Card, Label } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { SmtpSettings } from "@/server/smtp";

const REAUTH_HREF = `/api/auth/reauth?next=${encodeURIComponent("/admin/signups")}`;

export type SignupState = { mode: "open" | "invite_only" | "closed"; switchOpen: boolean };
type MailState = { settings: SmtpSettings | null; mailService: boolean };
type Invite = { id: string; email: string; createdAt: string; expiresAt: string; usedAt: string | null };

const message = (err: unknown) => (err instanceof Error ? err.message : "Something went wrong. Try again.");

/** A change needs a fresh sign-in. Send the person there; they come back to this page. */
function needsSignIn(err: unknown): boolean {
  if (apiErrorCode(err) !== "reauth_required") return false;
  window.location.assign(REAUTH_HREF);
  return true;
}

/** Load once on arrival. `reload` reads again after a change. */
function useLoaded<T>(url: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setData(await api<T>(url));
      setError(null);
    } catch (err) {
      setError(message(err));
    }
  }, [url]);
  useEffect(() => {
    let alive = true;
    api<T>(url).then(
      (next) => alive && setData(next),
      (err: unknown) => alive && setError(message(err)),
    );
    return () => {
      alive = false;
    };
  }, [url]);
  return { data, setData, error, reload };
}

function Problem({ children }: { children: string | null }) {
  return children ? (
    <Alert tone="error" role="alert" className="mt-3">
      {children}
    </Alert>
  ) : null;
}

/** What the switch and SIGNUP_MODE add up to, and whether the switch can change anything. */
export function SignupStatus({ state }: { state: SignupState }) {
  if (state.mode === "closed") {
    return (
      <Alert tone="warning">
        Sign-ups are closed by <code>SIGNUP_MODE=closed</code> in the server settings. It overrides the switch here. Change
        it on the host and restart Egg to let anyone make an account, invited or not.
      </Alert>
    );
  }
  if (!state.switchOpen) {
    return <p>Sign-ups are closed. Nobody new can make an account, including people with an invitation.</p>;
  }
  if (state.mode === "invite_only") {
    return (
      <p>
        Sign-ups are by invitation: the server setting <code>SIGNUP_MODE=invite_only</code> admits only invited email
        addresses.
      </p>
    );
  }
  return (
    <Alert tone="warning">
      Anyone who can use one of your sign-in methods can make an account, so invitations are not needed. For an invite-only
      beta, set <code>SIGNUP_MODE=invite_only</code> in the server settings and restart Egg.
    </Alert>
  );
}

function SignupsCard() {
  const { data, setData, error } = useLoaded<SignupState>("/api/admin/signups");

  async function change(open: boolean) {
    try {
      setData(await api<SignupState>("/api/admin/signups", { method: "PUT", body: { open } }));
    } catch (err) {
      if (!needsSignIn(err)) throw err;
    }
  }

  return (
    <Card id="signups-heading" title="Sign-ups" description="Close sign-ups at once, without a restart. People with an account still sign in.">
      {data ? (
        <div className="space-y-3">
          <SignupStatus state={data} />
          {data.mode !== "closed" ? (
            <ConfirmDialog
              trigger={
                <Button type="button" variant="outline">
                  {data.switchOpen ? "Close sign-ups" : "Open sign-ups"}
                </Button>
              }
              tone={data.switchOpen ? "destructive" : "default"}
              title={data.switchOpen ? "Close sign-ups?" : "Open sign-ups?"}
              description={
                data.switchOpen
                  ? "Nobody new can make an account until you open them again. Unused invitations stop working meanwhile."
                  : data.mode === "invite_only"
                    ? "Invited people can make accounts again."
                    : "Anyone who can use one of your sign-in methods can make an account."
              }
              confirmLabel={data.switchOpen ? "Close sign-ups" : "Open sign-ups"}
              pendingLabel="Saving…"
              onConfirm={() => change(!data.switchOpen)}
            />
          ) : null}
        </div>
      ) : error ? null : (
        <p className="text-muted-foreground">Loading…</p>
      )}
      <Problem>{error}</Problem>
    </Card>
  );
}

function inviteStatus(invite: Invite, now: number): string {
  if (invite.usedAt) return "Used";
  return new Date(invite.expiresAt).getTime() <= now ? "Expired" : "Not used yet";
}

function InvitationsCard() {
  const { data, error: loadError, reload } = useLoaded<Invite[]>("/api/admin/signup-invites");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ id: string; email: string; url: string } | null>(null);
  const [now] = useState(() => Date.now());

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setCreated(null);
    try {
      setCreated(await api("/api/admin/signup-invites", { method: "POST", body: { email } }));
      setEmail("");
      await reload();
    } catch (err) {
      if (!needsSignIn(err)) setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    try {
      await api(`/api/admin/signup-invites/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (created?.id === id) setCreated(null);
      await reload();
    } catch (err) {
      if (!needsSignIn(err)) throw err;
    }
  }

  return (
    <Card
      id="invitations-heading"
      title="Sign-up invitations"
      description="An invitation lets one email address make an account, once, within 7 days. Egg does not email it: copy the link and send it yourself."
    >
      <form onSubmit={create} className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1">
          <Label htmlFor="invite-email">Email address</Label>
          <Input
            id="invite-email"
            type="email"
            autoComplete="off"
            placeholder="name@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <Button type="submit" disabled={busy || !email.trim()} loading={busy}>
          Create invitation
        </Button>
      </form>
      <Problem>{error}</Problem>

      {created ? (
        <div role="status" className="mt-3 space-y-2">
          <p>
            Send this link to <span className="font-medium break-all">{created.email}</span>. It is shown only now. They
            open it and make their account within 15 minutes, with the same email address.
          </p>
          <CopyField value={created.url} label="Invitation link" />
        </div>
      ) : null}

      <div className="mt-4">
        {data?.length ? (
          <ul className="hairline-y overflow-hidden rounded-md shadow-border-base">
            {data.map((invite) => (
              <li key={invite.id} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <p className="font-medium break-all">{invite.email}</p>
                  <p className="text-label text-muted-foreground">
                    {inviteStatus(invite, now)}
                    {invite.usedAt ? null : (
                      <>
                        {" · expires "}
                        <LocalDateTime iso={new Date(invite.expiresAt).toISOString()} />
                      </>
                    )}
                  </p>
                </div>
                {invite.usedAt ? null : (
                  <ConfirmDialog
                    trigger={
                      <Button type="button" variant="outline" size="sm" aria-label={`Revoke the invitation for ${invite.email}`}>
                        Revoke
                      </Button>
                    }
                    tone="destructive"
                    title={`Revoke the invitation for ${invite.email}?`}
                    description="The link stops working at once."
                    confirmLabel="Revoke"
                    pendingLabel="Revoking…"
                    onConfirm={() => revoke(invite.id)}
                  />
                )}
              </li>
            ))}
          </ul>
        ) : data ? (
          <p className="text-muted-foreground">No invitations yet.</p>
        ) : loadError ? null : (
          <p className="text-muted-foreground">Loading invitations…</p>
        )}
        <Problem>{loadError}</Problem>
      </div>
    </Card>
  );
}

/** Only what the person typed is kept in `edits`; the rest shows what is saved. */
type MailEdits = Partial<{ host: string; port: string; username: string; password: string; fromAddress: string; secure: boolean }>;

export function MailForm({ saved, onSaved }: { saved: SmtpSettings | null; onSaved: (next: SmtpSettings) => void }) {
  const [edits, setEdits] = useState<MailEdits>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const host = edits.host ?? saved?.host ?? "";
  const port = edits.port ?? String(saved?.port ?? 465);
  const username = edits.username ?? saved?.username ?? "";
  const password = edits.password ?? "";
  const fromAddress = edits.fromAddress ?? saved?.fromAddress ?? "";
  const secure = edits.secure ?? saved?.secure ?? true;

  function edit(change: MailEdits) {
    setEdits((current) => ({ ...current, ...change }));
    setDone(false);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      const { settings } = await api<{ settings: SmtpSettings }>("/api/admin/smtp", {
        method: "PUT",
        body: {
          host: host.trim(),
          port: Number(port),
          username: username.trim() || null,
          ...(password ? { password } : {}),
          fromAddress: fromAddress.trim(),
          secure,
        },
      });
      onSaved(settings);
      setEdits({});
      setDone(true);
    } catch (err) {
      if (!needsSignIn(err)) setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-[1fr_8rem]">
        <div>
          <Label htmlFor="smtp-host">Host</Label>
          <Input id="smtp-host" required autoComplete="off" placeholder="smtp.example.com" value={host} onChange={(e) => edit({ host: e.target.value })} />
        </div>
        <div>
          <Label htmlFor="smtp-port">Port</Label>
          <Input id="smtp-port" type="number" required min={1} max={65535} value={port} onChange={(e) => edit({ port: e.target.value })} />
        </div>
      </div>
      <label className="flex cursor-pointer items-center gap-3 max-sm:min-h-10">
        <input type="checkbox" className="size-4 shrink-0" checked={secure} onChange={(e) => edit({ secure: e.target.checked })} />
        Use TLS from the start (port 465). Off uses STARTTLS where the server offers it.
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <Label htmlFor="smtp-username">Username (optional)</Label>
          <Input id="smtp-username" autoComplete="off" value={username} onChange={(e) => edit({ username: e.target.value })} />
        </div>
        <div>
          <Label htmlFor="smtp-password">Password</Label>
          <Input
            id="smtp-password"
            type="password"
            autoComplete="new-password"
            value={password}
            aria-describedby="smtp-password-hint"
            onChange={(e) => edit({ password: e.target.value })}
          />
          <p id="smtp-password-hint" className="mt-1.5 text-label text-muted-foreground">
            {saved?.hasPassword
              ? "A password is saved and cannot be shown. Leave empty to keep it. A new host needs it again."
              : "No password is saved."}
          </p>
        </div>
      </div>
      <div>
        <Label htmlFor="smtp-from">From address</Label>
        <Input id="smtp-from" type="email" required autoComplete="off" value={fromAddress} onChange={(e) => edit({ fromAddress: e.target.value })} />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={busy} loading={busy}>
          Save mail server
        </Button>
        <p role="status" className="text-label text-muted-foreground">
          {done ? "Saved." : null}
        </p>
      </div>
      <Problem>{error}</Problem>
    </form>
  );
}

function TestEmail({ adminEmail }: { adminEmail: string }) {
  const [to, setTo] = useState(adminEmail);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setSent(null);
    try {
      await api("/api/admin/smtp/test", { method: "POST", body: { to } });
      setSent(`The mail server accepted the message for ${to}. Check that it arrives.`);
    } catch (err) {
      if (!needsSignIn(err)) setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={send} className="mt-5 border-t pt-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1">
          <Label htmlFor="smtp-test-to">Send a test email to</Label>
          <Input id="smtp-test-to" type="email" required value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        <Button type="submit" variant="outline" disabled={busy || !to.trim()} loading={busy}>
          Send test email
        </Button>
      </div>
      <p className="mt-1.5 text-label text-muted-foreground">Uses the saved settings, so save your changes first.</p>
      {sent ? (
        <Alert tone="success" role="status" className="mt-3">
          {sent}
        </Alert>
      ) : null}
      <Problem>{error}</Problem>
    </form>
  );
}

function MailCard({ adminEmail }: { adminEmail: string }) {
  const { data, setData, error } = useLoaded<MailState>("/api/admin/smtp");
  return (
    <Card id="mail-heading" title="Mail server (SMTP)" description="Used for email sign-in codes, organization invitations and event emails.">
      {data ? (
        <>
          {data.mailService ? (
            <Alert tone="warning" className="mb-4">
              <code>EMAIL_WEBHOOK_URL</code> is set, so sign-in codes, invitations and event emails go through your own mail
              service instead of this server. Email notification destinations still use it.
            </Alert>
          ) : null}
          <MailForm saved={data.settings} onSaved={(settings) => setData({ ...data, settings })} />
          {data.settings ? <TestEmail adminEmail={adminEmail} /> : null}
        </>
      ) : error ? null : (
        <p className="text-muted-foreground">Loading…</p>
      )}
      <Problem>{error}</Problem>
    </Card>
  );
}

export function AdminSignups({ adminEmail }: { adminEmail: string }) {
  return (
    <div className="motion-enter space-y-6">
      <PageHeader
        title="Sign-ups and mail"
        description="Who can make an account on this Egg, and how it sends email. Changes need a fresh sign-in."
        actions={
          <Link href="/admin" className={buttonVariants({ variant: "outline", size: "sm" })}>
            Instance administration
          </Link>
        }
      />
      <SignupsCard />
      <InvitationsCard />
      <MailCard adminEmail={adminEmail} />
    </div>
  );
}
