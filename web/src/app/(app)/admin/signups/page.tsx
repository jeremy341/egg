import { Suspense } from "react";
import { notFound } from "next/navigation";
import { requireUser } from "@/server/auth/current";
import { isInstanceAdmin } from "@/server/admin-identity";
import { AdminSignups } from "@/components/admin-signups";
import { GenericSkeleton } from "@/components/skeletons/generic";

export const metadata = { title: "Sign-ups and mail · Instance administration" };

export default function AdminSignupsPage() {
  return (
    <Suspense fallback={<GenericSkeleton />}>
      <AdminSignupsContent />
    </Suspense>
  );
}

async function AdminSignupsContent() {
  const user = await requireUser();
  // The page is hidden from everyone else. The API checks administration again on every request.
  if (!(await isInstanceAdmin(user.id))) notFound();
  return <AdminSignups adminEmail={user.email ?? ""} />;
}
