import Link from "next/link";
import { NestMark } from "@/components/nest-mark";
import { PixelField } from "@/components/pixel-field";
import { Button } from "@/components/ui/button";
import { pixel } from "@/lib/fonts";

// Not "no-referrer": browsers then send `Origin: null` with the form below, and the same-origin check refuses it.
// "strict-origin" still never puts the token in a Referer header.
export const metadata = { title: "Sign in with a link", referrer: "strict-origin" as const };

type SearchParams = Promise<{
  token?: string | string[];
  next?: string | string[];
}>;

// Reads the signed-in user or request data: render per request, never prerender.
export const instant = false;

export default async function LoginLinkPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const token = typeof params.token === "string" && params.token.length <= 200 ? params.token : "";
  const next = typeof params.next === "string" ? params.next : "";
  const query = new URLSearchParams();
  if (token) query.set("token", token);
  if (next) query.set("next", next);

  return (
    <main className={`${pixel.variable} relative isolate flex min-h-[100dvh] flex-1 items-center justify-center overflow-hidden bg-background px-4 py-12`}>
      <PixelField className="[mask-image:radial-gradient(ellipse_at_center,black_20%,transparent_75%)]" />
      <div className="relative w-full max-w-[360px]">
        <Link href="/" aria-label="Egg, home" className="touch-target mx-auto block w-fit rounded-md outline-offset-4">
          <NestMark className="mx-auto size-10" />
        </Link>
        <h1 className="font-pixel mt-6 text-center text-[28px] leading-8 font-medium">Sign in to Egg</h1>
        <div className="mt-8 rounded-lg bg-card p-6 shadow-border-small">
          <p className="mb-4 text-sm text-muted-foreground">
            Continue to sign in to the existing account this one-time link was made for.
          </p>
          <form action={`/api/auth/login-link${query.size ? `?${query.toString()}` : ""}`} method="post">
            <Button type="submit" size="lg" className="w-full">Sign in</Button>
          </form>
        </div>
      </div>
    </main>
  );
}
