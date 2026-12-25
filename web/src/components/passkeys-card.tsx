"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { api, apiErrorCode } from "@/components/api";
import { createPasskey, passkeyErrorMessage } from "@/components/passkey-client";
import { Card, Label } from "@/components/settings-ui";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export type PasskeyItem = {
  id: string;
  name: string;
  added: string;
  lastUsed: string | null;
  synced: boolean;
};

type Editing = { id: string; action: "rename" | "remove" };

const NAME_MAX = 60;

/** Add, name and remove the account's passkeys. The server enforces the recent sign-in and every other rule. */
export function PasskeysCard({ passkeys, available }: { passkeys: PasskeyItem[]; available: boolean }) {
  const ids = useId();
  const router = useRouter();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function open(next: { adding?: boolean; editing?: Editing; name?: string } = {}) {
    setAdding(next.adding ?? false);
    setEditing(next.editing ?? null);
    setName(next.name ?? "");
    setError(null);
  }

  async function run(work: () => Promise<unknown>, fallback: string) {
    setBusy(true);
    setError(null);
    try {
      await work();
      open();
      router.refresh();
    } catch (err) {
      if (apiErrorCode(err) === "reauth_required") {
        // An API route that may leave for the sign-in provider, so it has to be a full navigation.
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.assign(`/api/auth/reauth?next=${encodeURIComponent("/account#passkeys-heading")}`);
        return;
      }
      setError(passkeyErrorMessage(err, fallback));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      id="passkeys-heading"
      title="Passkeys"
      description="Sign in with your fingerprint, face, device PIN or a security key. Your usual sign-in keeps working."
    >
      <div className="space-y-4">
        {passkeys.length === 0 ? (
          <p className="text-muted-foreground">No passkeys yet.</p>
        ) : (
          <ul className="hairline-y overflow-hidden rounded-md shadow-border-base">
            {passkeys.map((passkey) => {
              const action = editing?.id === passkey.id ? editing.action : null;
              return (
                <li key={passkey.id} className="px-3 py-2.5">
                  {action === "rename" ? (
                    <form
                      className="space-y-3"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void run(
                          () => api(`/api/account/passkeys/${encodeURIComponent(passkey.id)}`, {
                            method: "PATCH",
                            body: { name },
                          }),
                          "Could not rename the passkey."
                        );
                      }}
                    >
                      <div>
                        <Label htmlFor={`${ids}-rename`}>New name</Label>
                        <Input
                          id={`${ids}-rename`}
                          autoFocus
                          required
                          maxLength={NAME_MAX}
                          value={name}
                          onChange={(event) => setName(event.target.value)}
                        />
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Button type="submit" size="sm" disabled={busy || !name.trim()} loading={busy}>
                          {busy ? "Saving…" : "Save name"}
                        </Button>
                        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => open()}>
                          Cancel
                        </Button>
                      </div>
                    </form>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="flex min-w-0 items-center gap-2 font-medium">
                          <span className="truncate">{passkey.name}</span>
                          {passkey.synced ? <Badge variant="outline">Synced</Badge> : null}
                        </p>
                        <p className="text-label text-muted-foreground">
                          Added {passkey.added} · {passkey.lastUsed ? `Last used ${passkey.lastUsed}` : "Not used yet"}
                        </p>
                      </div>
                      {action === "remove" ? null : (
                        <div className="flex gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            aria-label={`Rename ${passkey.name}`}
                            onClick={() => open({ editing: { id: passkey.id, action: "rename" }, name: passkey.name })}
                          >
                            Rename
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            aria-label={`Remove ${passkey.name}`}
                            onClick={() => open({ editing: { id: passkey.id, action: "remove" } })}
                          >
                            Remove
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                  {action === "remove" ? (
                    <div className="mt-3 space-y-3">
                      <p className="text-muted-foreground">
                        Remove this passkey? You will no longer be able to sign in with it. Your device may still list it
                        until you delete it there.
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          size="sm"
                          autoFocus
                          disabled={busy}
                          loading={busy}
                          onClick={() =>
                            void run(
                              () => api(`/api/account/passkeys/${encodeURIComponent(passkey.id)}`, { method: "DELETE" }),
                              "Could not remove the passkey."
                            )
                          }
                        >
                          {busy ? "Removing…" : "Remove passkey"}
                        </Button>
                        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => open()}>
                          Keep it
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}

        {!available ? (
          <Alert tone="note">
            Passkeys need Egg to be served over HTTPS on a domain name, or at localhost. This instance is not, so none
            can be added.
          </Alert>
        ) : adding ? (
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void run(() => createPasskey(name), "Could not add the passkey.");
            }}
          >
            <div>
              <Label htmlFor={`${ids}-name`}>Name this passkey</Label>
              <Input
                id={`${ids}-name`}
                autoFocus
                required
                maxLength={NAME_MAX}
                placeholder="Work laptop"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy || !name.trim()} loading={busy}>
                {busy ? "Waiting for your device…" : "Create passkey"}
              </Button>
              <Button type="button" variant="outline" disabled={busy} onClick={() => open()}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <div>
            <Button type="button" variant="outline" disabled={busy} onClick={() => open({ adding: true })}>
              Add a passkey
            </Button>
          </div>
        )}

        {error ? (
          <Alert tone="error" role="alert">
            {error}
          </Alert>
        ) : null}
      </div>
    </Card>
  );
}
