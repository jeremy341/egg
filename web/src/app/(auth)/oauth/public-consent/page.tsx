import Link from "next/link";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { InfoIcon, WarningCircleIcon } from "@phosphor-icons/react/dist/ssr";
import { SCOPE_LABEL, SHORT_LIVED_NOTE, holdsShortLivedScope, type Scope } from "@/server/api-tokens";
import { NestMark } from "@/components/nest-mark";
import { PixelField } from "@/components/pixel-field";
import { Button, buttonVariants } from "@/components/ui/button";
import { pixel } from "@/lib/fonts";
import { getCurrentUser } from "@/server/auth/current";
import { pendingConsent } from "@/server/auth/oauth-server";
import { cn } from "@/lib/utils";

export const metadata = { title: "Allow access" };

const shell =
  "relative isolate flex min-h-[100dvh] flex-1 items-center justify-center overflow-hidden bg-background px-4 py-12";

/** A note box in the shape the sign-in page draws its notices. */
function Notice({ children }: { role?: "alert"; children: React.ReactNode }) {
  return (
    <div
      role="alert"
      className="flex gap-3 rounded-lg bg-[var(--tone-error-bg)] p-4 text-foreground shadow-[0_0_0_1px_var(--tone-error-ring)]"
    >
      <WarningCircleIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[var(--tone-error-icon)]" />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/**
 * The OAuth consent screen. The owner of the account sees which client is
 * asking, everything it wants to do, and what leaves with it: an ordinary
 * access token with only the scopes left checked. Unchecked scopes are
 * simply not granted; nothing can be added here that the client did not ask
 * for in the authorize URL.
 */
export default function ConsentPage({
  searchParams,
}: {
  searchParams: Promise<{ request?: string; error?: string }>;
}) {
  // The data reads sit behind a Suspense boundary, as on the sign-in page, so the route can
  // stream per request instead of failing the static prerender.
  return (
    <Suspense fallback={<main className={cn(pixel.variable, shell)} />}>
      <ConsentBody searchParams={searchParams} />
    </Suspense>
  );
}

async function ConsentBody({
  searchParams,
}: {
  searchParams: Promise<{ request?: string; error?: string }>;
}) {
  await connection();
  const { request: requestId = "", error } = await searchParams;
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const pending = await pendingConsent(requestId, user.id);
  const host = pending ? new URL(pending.redirectUri).host : null;

  return (
    <main className={cn(pixel.variable, shell)}>
      <PixelField className="[mask-image:radial-gradient(ellipse_at_center,black_20%,transparent_75%)]" />
      <div className="relative w-full max-w-[420px]">
        <div className="motion-enter">
          <Link href="/" aria-label="Egg, home" className="touch-target mx-auto block w-fit rounded-md outline-offset-4">
            <NestMark className="mx-auto size-10" />
          </Link>
        </div>
        <h1 className="motion-enter font-pixel mt-6 text-center text-[28px] leading-8 font-medium">
          Allow access
        </h1>

        <div className="motion-enter mt-8 rounded-lg bg-card p-6 shadow-border-small">
          {pending && host ? (
            <>
              <h2 className="text-label font-medium">{pending.clientName}</h2>
              <p className="mt-1 text-[13px] text-muted-foreground">
                This app is asking to connect to your Egg through OAuth. It will send you back to{" "}
                <span className="font-mono">{host}</span>.
              </p>

              <form action="/api/oauth/authorize" method="post" className="mt-5">
                <input type="hidden" name="request" value={requestId} />
                <fieldset>
                  <legend className="mb-1.5 text-[13px] font-medium">What it may do</legend>
                  {error === "scopes" ? (
                    <p role="alert" className="mb-2 text-label text-destructive">
                      Pick at least one permission, or choose Deny.
                    </p>
                  ) : null}
                  <ul className="hairline-y overflow-hidden rounded-md shadow-border-base">
                    {pending.scopes.map((scope: Scope) => {
                      const risky = holdsShortLivedScope([scope]);
                      const noteId = `scope-${scope.replace(/\W/g, "-")}-note`;
                      return (
                        <li key={scope}>
                          <label className={cn("flex min-h-11 cursor-pointer items-start gap-3 px-3 py-2.5", risky && "bg-[var(--tone-warning-bg)]")}>
                            <input type="checkbox" name="scopes" value={scope} defaultChecked className="mt-1 shrink-0" aria-describedby={noteId} />
                            <span className="min-w-0">
                              <span className="block">{SCOPE_LABEL[scope]}</span>
                              <span className="block font-mono text-caption text-muted-foreground">{scope}</span>
                              {risky ? (
                                <span id={noteId} className="mt-1 block max-w-[62ch] text-caption text-muted-foreground">
                                  Acts on the container itself. {SHORT_LIVED_NOTE}
                                </span>
                              ) : null}
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                </fieldset>

                <p className="mt-4 text-[13px] text-muted-foreground">
                  Allowing this creates an access token that lasts 7 days. You can see and revoke it any time on the
                  Developer page.
                </p>

                <div className="mt-5 flex flex-col gap-2">
                  <Button type="submit" name="decision" value="approve" size="lg" className="w-full">
                    Allow access
                  </Button>
                  <Button type="submit" name="decision" value="deny" variant="outline" size="lg" className="w-full">
                    Deny
                  </Button>
                </div>
              </form>
            </>
          ) : (
            <>
              <Notice role="alert">
                This request is not waiting for an answer any more. It may have expired (requests wait 10 minutes),
                been answered already, or been opened from another account.
              </Notice>
              <p className="mt-4 text-[13px] text-muted-foreground">
                Start again from the app that sent you here.
              </p>
              <Link
                href="/projects"
                className={cn(buttonVariants({ variant: "outline", size: "lg" }), "mt-5 w-full")}
              >
                Back to your projects
              </Link>
            </>
          )}
        </div>
      </div>
    </main>
  );
}
