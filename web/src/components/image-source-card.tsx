"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/components/api";
import { Card, Label } from "@/components/settings-ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { changedFields, useServerForm } from "@/components/kept-page-state";
import { parseImageRef } from "@/server/deploy/image-ref";

type Login = { id: string; host: string; username: string };
type PullPolicy = "auto" | "always" | "cached";

/** The image an image app runs, the login that pulls it, and when to pull. Applies at the next deploy. */
export function ImageSourceCard({ project }: {
  project: { id: string; imageRef: string | null; pullPolicy: PullPolicy; registryCredentialId: string | null };
}) {
  const router = useRouter();
  // This card is kept while its page is hidden, so it follows newer props and saves only what changed.
  const { form, base, setForm, markSaved } = useServerForm({
    image: project.imageRef ?? "",
    loginId: project.registryCredentialId ?? "",
    pullPolicy: project.pullPolicy,
  });
  const { image, loginId, pullPolicy } = form;
  const setImage = (next: string) => setForm((f) => ({ ...f, image: next }));
  const setLoginId = (next: string) => setForm((f) => ({ ...f, loginId: next }));
  const setPullPolicy = (next: PullPolicy) => setForm((f) => ({ ...f, pullPolicy: next }));
  const [logins, setLogins] = useState<Login[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let live = true;
    api<{ logins: Login[] }>("/api/registries").then((r) => { if (live) setLogins(r.logins); }).catch(() => {});
    return () => { live = false; };
  }, []);

  const parsed = image.trim() ? parseImageRef(image) : null;
  const host = parsed?.ok ? parsed.ref.host : null;
  const usable = logins.filter((l) => l.host === host || l.id === loginId);
  const changes = changedFields({ ...base, image: base.image.trim() }, { ...form, image: image.trim() });
  const changed = Object.keys(changes).length > 0;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      // A login is checked against the image's host, so the two are always sent together.
      const source = changes.image !== undefined || changes.loginId !== undefined;
      await api(`/api/projects/${project.id}/image`, {
        body: {
          ...(source ? { imageRef: image.trim(), registryCredentialId: loginId || null } : {}),
          ...(changes.pullPolicy !== undefined ? { pullPolicy } : {}),
        },
      });
      markSaved(form);
      setMsg({ ok: true, text: "Saved. Deploy to run this image." });
      router.refresh();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Could not save" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      id="image-heading"
      title="Image"
      description="The image this app runs. A change applies at the next deploy, and a rollback goes back to the image a release ran."
      docsHref="/docs/image-apps"
      docsTopic="image apps"
      footer={
        <>
          {msg ? <p role={msg.ok ? "status" : "alert"} className={msg.ok ? "text-label text-muted-foreground" : "text-label text-destructive"}>{msg.text}</p> : <span />}
          <Button type="submit" form="image-form" disabled={!changed || parsed?.ok !== true} loading={busy}>{busy ? "Saving…" : "Save"}</Button>
        </>
      }
    >
      <form id="image-form" onSubmit={save} className="grid gap-4 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <Label htmlFor="is-image">Image</Label>
          <Input id="is-image" value={image} onChange={(e) => setImage(e.target.value)} className="font-mono" autoComplete="off" spellCheck={false} aria-invalid={parsed?.ok === false || undefined} aria-describedby="is-image-help" />
          <p id="is-image-help" className="mt-1.5 text-label text-muted-foreground">
            {parsed?.ok === false ? <span className="text-destructive">{parsed.reason}</span> : "Such as nginx:1.27 or ghcr.io/you/app:1.2.0."}
          </p>
        </div>
        <div>
          <Label htmlFor="is-login">Registry login</Label>
          <NativeSelect id="is-login" value={loginId} onChange={(e) => setLoginId(e.target.value)}>
            <option value="">None: the image is public</option>
            {usable.map((l) => <option key={l.id} value={l.id}>{l.username} on {l.host}</option>)}
          </NativeSelect>
        </div>
        <div>
          <Label htmlFor="is-pull">When to pull</Label>
          <NativeSelect id="is-pull" value={pullPolicy} onChange={(e) => setPullPolicy(e.target.value as PullPolicy)}>
            <option value="auto">When the server does not have it yet</option>
            <option value="always">On every deploy</option>
            <option value="cached">Never: use the copy on the server</option>
          </NativeSelect>
        </div>
      </form>
    </Card>
  );
}
