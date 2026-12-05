import { Suspense } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { NestMark } from "@/components/nest-mark";
import { Skeleton, SkeletonText } from "@/components/ui/skeleton";
import { pixel } from "@/lib/fonts";
import { timeAgo } from "@/lib/status";
import { cn } from "@/lib/utils";
import { getPublicCollection } from "@/server/status-collections";

type Props = { params: Promise<{ key: string }> };

// A status page is for whoever has the link, not for search engines.
export const metadata = {
  title: "Status",
  robots: { index: false, follow: false },
};

const MEMBER_HEADLINE = {
  up: { text: "Answering", glyph: "bg-ready" },
  down: { text: "Not responding", glyph: "bg-[var(--status-error)]" },
  unknown: { text: "No data yet", glyph: "bg-[var(--ds-gray-600)]" },
} as const;

const MEMBER_DETAIL = {
  up: "The app is answering.",
  down: "The app has stopped answering.",
  unknown: "Checks have not run for this app yet.",
} as const;

const VALID_KEY = /^[A-Za-z0-9_-]{8,40}$/;

const column = "relative mx-auto w-full max-w-[640px] px-4 py-16";

async function Content({ params }: Props) {
  await connection();
  const { key } = await params;
  const collection = VALID_KEY.test(key) ? await getPublicCollection(key) : null;
  if (!collection) notFound();

  return (
    <div className={cn(column, "motion-enter")}>
      <h1 className="text-title-1">{collection.name}</h1>

      <section aria-labelledby="members" className="mt-8 rounded-lg bg-card p-6 shadow-border-small">
        <h2 id="members" className="sr-only">
          Member status
        </h2>
        {collection.members.length === 0 ? (
          <p className="text-muted-foreground">No projects have been added to this collection yet.</p>
        ) : (
          <ul className="-mx-6 -my-2">
            {collection.members.map((member) => {
              const head = MEMBER_HEADLINE[member.monitorState];
              return (
                <li key={member.slug} className="flex items-center justify-between gap-4 border-t px-6 py-3 first:border-t-0">
                  <div className="min-w-0">
                    <p className="truncate text-label font-medium">{member.name}</p>
                    {/* The same facts as the state word, as text, so no detail lives only in a colour. */}
                    <p className="mt-0.5 text-caption text-muted-foreground">
                      {MEMBER_DETAIL[member.monitorState]}
                      {member.monitorSince && member.monitorState !== "unknown" ? ` Since ${timeAgo(member.monitorSince)}.` : ""}
                      {member.lastDeployAge ? ` Last deploy ${member.lastDeployAge}.` : ""}
                    </p>
                  </div>
                  <span className="font-pixel flex shrink-0 items-center gap-2 text-[15px] leading-6">
                    <span aria-hidden="true" className={cn("size-3 shrink-0", head.glyph)} />
                    {head.text}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <p className="mt-12 flex items-center gap-2 text-[13px] text-muted-foreground">
        <NestMark className="size-4" />
        <Link href="/" className="link">
          Hosted with Egg
        </Link>
      </p>
    </div>
  );
}

/** Same column as the page: name, then one card with a row per member project. */
function CollectionSkeleton() {
  return (
    <div className={column} aria-busy="true">
      <SkeletonText size="title-1" width="w-48" />
      <div className="mt-8 rounded-lg bg-card px-6 py-2 shadow-border-small" aria-hidden="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="flex items-center justify-between gap-4 border-t py-3 first:border-t-0">
            <div className="min-w-0">
              <SkeletonText size="label" width="w-40" />
              <SkeletonText size="caption" width="w-56" className="mt-1.5" />
            </div>
            <Skeleton className="h-5 w-24" />
          </div>
        ))}
      </div>
    </div>
  );
}

export default function StatusCollectionPage({ params }: Props) {
  return (
    <main className={cn(pixel.variable, "flex-1 bg-background-subtle")}>
      <div aria-hidden="true" className="relative -mb-56 h-56 overflow-hidden">
        <div
          className="page-grid absolute inset-0 [mask-image:linear-gradient(to_bottom,#000,transparent)]"
          style={{ backgroundSize: "30px 30px" }}
        />
      </div>
      <Suspense fallback={<CollectionSkeleton />}>
        <Content params={params} />
      </Suspense>
    </main>
  );
}
