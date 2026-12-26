"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeftIcon, CubeIcon, HardDrivesIcon } from "@phosphor-icons/react";
import { api } from "@/components/api";
import type { TargetCapabilities, WorkloadKind } from "@/components/hosting-options";
import { Label } from "@/components/settings-ui";
import { AdvancedSection } from "@/components/ui/advanced-section";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { serverAddress } from "@/lib/site";
import { parseImageRef } from "@/server/deploy/image-ref";

type Server = { id: string; host: string; nestUsername: string };
type Login = { id: string; host: string; username: string };
type PullPolicy = "auto" | "always" | "cached";

const NEW_LOGIN = "new";
const NAME_OK = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const PULL_LABELS: Record<PullPolicy, string> = {
  auto: "Pull when the server does not have it yet (usual)",
  always: "Pull on every deploy",
  cached: "Never pull: use the copy already on the server",
};

function Hint({ id, children }: { id: string; children: React.ReactNode }) {
  return <p id={id} className="mt-1.5 text-label text-muted-foreground">{children}</p>;
}

/** A name for the app from the image: ghcr.io/acme/shop:1.2 becomes "shop". */
function nameFromImage(image: string) {
  const last = image.trim().split("@")[0].split("/").pop() ?? "";
  return last.split(":")[0].toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}

function validPort(value: string) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

/**
 * Create an app that runs a container image from a registry: no repository and no build.
 * Egg pulls the image and runs it with the same health check, rollback and Stop/Start as any app.
 */
export function NewImageApp({
  servers,
  onBack,
  onDone,
}: {
  servers: Server[];
  onBack: () => void;
  /** The app is made and deploying, and the page is about to move to it. */
  onDone?: () => void;
}) {
  const router = useRouter();
  const [serverId, setServerId] = useState(servers[0]?.id ?? "");
  const [capability, setCapability] = useState<{ serverId: string; ok: boolean; reason: string | null } | null>(null);
  const [image, setImage] = useState("");
  const [editedName, setName] = useState<string | null>(null);
  const [containerPort, setContainerPort] = useState("80");
  const [serverPort, setServerPort] = useState("");
  const [workloadKind, setWorkloadKind] = useState<WorkloadKind>("web");
  const [healthPath, setHealthPath] = useState("/");
  const [pullPolicy, setPullPolicy] = useState<PullPolicy>("auto");
  const [logins, setLogins] = useState<Login[]>([]);
  const [loginId, setLoginId] = useState("");
  const [username, setUsername] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; advanced: boolean } | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Set once each exists, so a retry after a failed deploy does not create them twice.
  const [createdLogin, setCreatedLogin] = useState<string | null>(null);
  const [created, setCreated] = useState<{ id: string; slug: string } | null>(null);

  useEffect(() => headingRef.current?.focus({ preventScroll: true }), []);

  useEffect(() => {
    if (!serverId) return;
    let live = true;
    api<TargetCapabilities>(`/api/servers/${serverId}/capabilities`)
      .then((c) => { if (live) setCapability({ serverId, ok: c.deploymentModes.image, reason: c.docker.reason }); })
      .catch((e) => { if (live) setCapability({ serverId, ok: false, reason: e instanceof Error ? e.message : "The server could not be checked." }); });
    return () => { live = false; };
  }, [serverId]);

  useEffect(() => {
    let live = true;
    api<{ logins: Login[] }>("/api/registries").then((r) => { if (live) setLogins(r.logins); }).catch(() => {});
    return () => { live = false; };
  }, []);

  const parsed = image.trim() ? parseImageRef(image) : null;
  const host = parsed?.ok ? parsed.ref.host : null;
  const hostLogins = host ? logins.filter((l) => l.host === host) : [];
  const name = editedName ?? nameFromImage(image);
  const nameOk = NAME_OK.test(name);
  const checked = capability?.serverId === serverId ? capability : null;
  const portOk = validPort(containerPort) && (serverPort.trim() === "" || validPort(serverPort));
  const loginReady = loginId !== NEW_LOGIN || (username.trim() !== "" && token !== "");
  const ready = Boolean(parsed?.ok) && nameOk && portOk && loginReady && checked?.ok === true;
  // A retry only deploys, so what the app was created with stops taking edits.
  const locked = busy || created !== null;

  const summary = [
    workloadKind === "worker" ? "background worker" : "website or API",
    loginId === "" ? "public image" : "private image",
    pullPolicy === "auto" ? "pulls when missing" : pullPolicy === "always" ? "pulls every deploy" : "never pulls",
  ].join(" · ");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ready) return;
    setError(null);
    setBusy(true);
    let project = created;
    try {
      let registryCredentialId: string | null = loginId === "" ? null : loginId;
      if (loginId === NEW_LOGIN) {
        registryCredentialId = createdLogin;
        if (!registryCredentialId) {
          const res = await api<{ login: { id: string } }>("/api/registries", {
            body: { host, username: username.trim(), password: token },
          }).catch((err: unknown) => {
            throw Object.assign(new Error(err instanceof Error ? err.message : "The login could not be saved."), { advanced: true });
          });
          registryCredentialId = res.login.id;
          setCreatedLogin(registryCredentialId);
        }
      }
      if (!project) {
        const port = Number(serverPort.trim() || containerPort);
        const res = await api<{ project: { id: string; slug: string } }>("/api/projects", {
          body: {
            serverId,
            name,
            slug: name,
            repoUrl: "",
            deploymentMode: "image",
            imageRef: image.trim(),
            pullPolicy,
            registryCredentialId,
            workloadKind,
            containerPort: Number(containerPort),
            ...(workloadKind === "web" ? { port, healthPath: healthPath.trim() || "/" } : { listenPort: serverPort.trim() ? port : null }),
            autoDeploy: false,
          },
        }).catch((err: unknown) => {
          const text = err instanceof Error ? err.message : "The app could not be created.";
          throw Object.assign(new Error(text), { advanced: /port|login|registry/i.test(text) });
        });
        project = res.project;
        setCreated(project);
      }
      const dep = await api<{ deployment: { id: string } }>(`/api/projects/${project.id}/deploy`, { body: {} });
      onDone?.();
      router.push(`/projects/${project.slug}/deployments/${dep.deployment.id}`);
    } catch (err) {
      setError({
        text: project
          ? `The app was created, but the deploy did not start: ${err instanceof Error ? err.message : "error"}. Press Deploy to try again.`
          : err instanceof Error ? err.message : "Something went wrong",
        advanced: Boolean((err as { advanced?: boolean }).advanced),
      });
      setBusy(false);
    }
  }

  if (servers.length === 0) {
    return (
      <div className="motion-enter mx-auto w-full max-w-[600px]">
        <EmptyState
          icon={<HardDrivesIcon />}
          title="Connect a server first"
          description="An image runs on one of your servers."
          action={<Button render={<Link href="/connect" />}>Connect a server</Button>}
        />
      </div>
    );
  }

  return (
    <section
      aria-labelledby="image-heading"
      className="motion-enter mx-auto w-full max-w-[600px] rounded-lg bg-card p-5 shadow-border-small"
    >
      <Button variant="ghost" size="sm" className="-ml-2 mb-2" onClick={onBack}>
        <ArrowLeftIcon aria-hidden="true" />
        Back
      </Button>
      <h1 id="image-heading" ref={headingRef} tabIndex={-1} className="text-title-2 focus:outline-none focus-visible:outline-none">
        Run a container image
      </h1>
      <p className="mt-1 text-muted-foreground">
        Egg pulls a ready-made image from a registry and runs it. There is no code to build. Redeploy to pick up a new
        version of the image.
      </p>

      <form onSubmit={submit} className="mt-5 space-y-4" noValidate>
        <fieldset disabled={locked} className="min-w-0 space-y-4">
          <div>
            <Label htmlFor="img-ref">Image</Label>
            <Input
              id="img-ref"
              value={image}
              onChange={(e) => setImage(e.target.value)}
              placeholder="nginx:1.27 or ghcr.io/you/app:1.2.0"
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              aria-invalid={parsed?.ok === false || undefined}
              aria-describedby="img-ref-help"
            />
            <Hint id="img-ref-help">
              {parsed?.ok === false ? (
                <span className="text-destructive">{parsed.reason}</span>
              ) : parsed?.ok && parsed.ref.movableTag ? (
                "This tag can point at a different image later. A version tag, such as :1.27, keeps each deploy the same."
              ) : (
                "The name you would give to docker pull. Docker Hub is used when no registry is named."
              )}
            </Hint>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="img-server">Nest server</Label>
              <NativeSelect id="img-server" value={serverId} onChange={(e) => setServerId(e.target.value)} aria-describedby="img-server-help">
                {servers.map((s) => <option key={s.id} value={s.id}>{serverAddress(s)}</option>)}
              </NativeSelect>
              <Hint id="img-server-help">
                {checked === null ? "Checking that this server can run images…" : checked.ok ? "Where the image will run." : "This server cannot run images yet."}
              </Hint>
            </div>
            <div>
              <Label htmlFor="img-name">App name</Label>
              <Input
                id="img-name"
                value={name}
                onChange={(e) => setName(e.target.value.toLowerCase())}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={(name !== "" && !nameOk) || undefined}
                aria-describedby="img-name-help"
              />
              <Hint id="img-name-help">
                {name !== "" && !nameOk
                  ? <span className="text-destructive">Use up to 40 lowercase letters, numbers and hyphens, starting and ending with a letter or number.</span>
                  : "A short name for this app in Egg."}
              </Hint>
            </div>
          </div>

          {checked && !checked.ok ? (
            <Alert tone="warning" title="Images need Docker Compose on the server">
              {checked.reason ?? "Docker could not be verified on this server."} Install Docker with the Compose plugin, then
              come back.
            </Alert>
          ) : null}

          <div>
            <Label htmlFor="img-port">Port the image listens on</Label>
            <Input
              id="img-port"
              value={containerPort}
              onChange={(e) => setContainerPort(e.target.value)}
              inputMode="numeric"
              className="w-32 font-mono"
              aria-invalid={!validPort(containerPort) || undefined}
              aria-describedby="img-port-help"
            />
            <Hint id="img-port-help">The image&apos;s documentation says which one. nginx and most web servers use 80.</Hint>
          </div>

          <AdvancedSection summary={summary} forceOpen={Boolean(error?.advanced) || (loginId === NEW_LOGIN && !loginReady)}>
            <div className="grid gap-4 px-4 pb-4 sm:grid-cols-2">
              <div>
                <Label htmlFor="img-kind">Kind of app</Label>
                <NativeSelect id="img-kind" value={workloadKind} onChange={(e) => setWorkloadKind(e.target.value as WorkloadKind)}>
                  <option value="web">Website or API</option>
                  <option value="worker">Bot or background worker</option>
                </NativeSelect>
              </div>
              <div>
                <Label htmlFor="img-host-port">Port on your server</Label>
                <Input
                  id="img-host-port"
                  value={serverPort}
                  onChange={(e) => setServerPort(e.target.value)}
                  inputMode="numeric"
                  placeholder={workloadKind === "web" ? containerPort : "none"}
                  className="font-mono"
                  aria-invalid={(serverPort.trim() !== "" && !validPort(serverPort)) || undefined}
                  aria-describedby="img-host-port-help"
                />
                <Hint id="img-host-port-help">Reachable on 127.0.0.1 only. Domains point here. Change it if another app uses it.</Hint>
              </div>
              {workloadKind === "web" ? (
                <div>
                  <Label htmlFor="img-health">Health check path</Label>
                  <Input id="img-health" value={healthPath} onChange={(e) => setHealthPath(e.target.value)} className="font-mono" aria-describedby="img-health-help" />
                  <Hint id="img-health-help">Egg sends visitors only after this path answers.</Hint>
                </div>
              ) : null}
              <div>
                <Label htmlFor="img-pull">When to pull</Label>
                <NativeSelect id="img-pull" value={pullPolicy} onChange={(e) => setPullPolicy(e.target.value as PullPolicy)}>
                  {(Object.keys(PULL_LABELS) as PullPolicy[]).map((p) => <option key={p} value={p}>{PULL_LABELS[p]}</option>)}
                </NativeSelect>
              </div>
              <div className="sm:col-span-2">
                <Label htmlFor="img-login">Registry login</Label>
                <NativeSelect id="img-login" value={loginId} onChange={(e) => setLoginId(e.target.value)} aria-describedby="img-login-help">
                  <option value="">None: the image is public</option>
                  {hostLogins.map((l) => <option key={l.id} value={l.id}>{l.username} on {l.host}</option>)}
                  {host ? <option value={NEW_LOGIN}>Add a login for {host}…</option> : null}
                </NativeSelect>
                <Hint id="img-login-help">
                  {host ? "Only for a private image. The token is stored encrypted and never shown again." : "Enter the image first."}
                </Hint>
              </div>
              {loginId === NEW_LOGIN ? (
                <>
                  <div>
                    <Label htmlFor="img-user">Username</Label>
                    <Input id="img-user" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" spellCheck={false} />
                  </div>
                  <div>
                    <Label htmlFor="img-token">Password or access token</Label>
                    <Input id="img-token" type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="new-password" aria-describedby="img-token-help" />
                    <Hint id="img-token-help">A read-only token is enough.</Hint>
                  </div>
                </>
              ) : null}
            </div>
          </AdvancedSection>
        </fieldset>

        {error ? <Alert tone="error" role="alert">{error.text}</Alert> : null}
        {created && !busy ? (
          <p className="text-label text-muted-foreground">
            The app now exists, so change its settings on its{" "}
            <Link href={`/projects/${created.slug}/settings`} className="link">
              settings page
            </Link>
            .
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-label text-muted-foreground">
            <Link href="/docs/image-apps" className="link">How image apps work</Link>
          </p>
          <Button type="submit" disabled={!ready} loading={busy}>
            <CubeIcon aria-hidden="true" />
            {busy ? "Deploying…" : created ? "Deploy" : "Create and deploy"}
          </Button>
        </div>
      </form>
    </section>
  );
}
