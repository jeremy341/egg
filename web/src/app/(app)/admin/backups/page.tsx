import { Suspense } from "react";
import { notFound } from "next/navigation";
import { AdminBackups } from "@/components/admin-backups";
import { GenericSkeleton } from "@/components/skeletons/generic";
import { requireUser } from "@/server/auth/current";
import { isInstanceAdmin } from "@/server/admin-identity";

export const metadata = { title: "Backups · Instance administration" };

export default function AdminBackupsPage() {
  return (
    <Suspense fallback={<GenericSkeleton />}>
      <AdminBackupsContent />
    </Suspense>
  );
}

async function AdminBackupsContent() {
  const user = await requireUser();
  // The page is hidden from everyone else. The API checks administration again on every request.
  if (!(await isInstanceAdmin(user.id))) notFound();
  return <AdminBackups />;
}
