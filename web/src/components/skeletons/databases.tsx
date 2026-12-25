import {
  LoadingRegion,
  Skeleton,
  SkeletonCard,
  SkeletonCircle,
  SkeletonPageHeader,
  SkeletonText,
} from "@/components/ui/skeleton";

/** /databases: header, the add form, then database rows. */
export function DatabasesSkeleton() {
  return (
    <LoadingRegion label="Loading databases…">
      <SkeletonPageHeader description />
      <div className="space-y-6">
        <SkeletonCard footer>
          <div className="grid gap-4 p-4 md:grid-cols-3">
            {[0, 1, 2].map((i) => (
              <div key={i}>
                <SkeletonText size="label" width="w-20" className="mb-1.5" />
                <Skeleton className="h-9 w-full max-sm:h-10" />
              </div>
            ))}
          </div>
        </SkeletonCard>
        <SkeletonCard>
          <div className="hairline-y">
            {[0, 1].map((i) => (
              <div key={i} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <SkeletonText size="body" width="w-40" />
                  <SkeletonText size="label" width="w-56" />
                </div>
                <div className="flex items-center gap-2">
                  <SkeletonCircle size={8} />
                  <SkeletonText size="label" width="w-14" />
                  <Skeleton className="h-7 w-20 max-sm:h-10" />
                </div>
              </div>
            ))}
          </div>
        </SkeletonCard>
      </div>
    </LoadingRegion>
  );
}

/** /databases/[id]: header and the four cards. */
export function DatabaseSkeleton() {
  return (
    <LoadingRegion label="Loading the database…">
      <SkeletonPageHeader description />
      <div className="space-y-6">
        {[0, 1, 2].map((i) => (
          <SkeletonCard key={i} footer>
            <div className="space-y-3 p-5">
              <SkeletonText size="body" width="w-32" />
              <SkeletonText size="label" width="w-72" />
              <Skeleton className="h-9 w-full max-sm:h-10" />
            </div>
          </SkeletonCard>
        ))}
      </div>
    </LoadingRegion>
  );
}
