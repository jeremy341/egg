import {
  LoadingRegion,
  Skeleton,
  SkeletonPageHeader,
  SkeletonText,
} from "@/components/ui/skeleton";

/** Loading state for /templates: header, search field, then six template cards. */
export default function Loading() {
  return (
    <LoadingRegion label="Loading templates…">
      <SkeletonPageHeader description />
      <Skeleton className="h-9 w-full max-w-[360px] max-sm:h-10" />
      <div className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="rounded-lg bg-card p-4 shadow-border-small">
            <SkeletonText size="body" width="w-40" />
            <SkeletonText size="body" width="w-full" />
            <Skeleton className="mt-4 ml-auto h-8 w-28 max-sm:h-10" />
          </div>
        ))}
      </div>
    </LoadingRegion>
  );
}
