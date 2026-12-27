import { Suspense } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireUser } from "@/server/auth/current";
import { isInstanceAdmin } from "@/server/admin-identity";
import { adminOverview } from "@/server/admin";
import { AdminDashboard } from "@/components/admin-dashboard";
import { AdminAdministrators } from "@/components/admin-administrators";
import { AdminInstanceHealth } from "@/components/admin-instance-health";
import { AdminSetupChecklist } from "@/components/admin-setup-checklist";
import { RecoveryCard } from "@/components/recovery-card";
import { GenericSkeleton } from "@/components/skeletons/generic";
import { buttonVariants } from "@/components/ui/button";

export const metadata = { title: "Instance administration" };

export default function AdminPage() {
  return (
    <Suspense fallback={<GenericSkeleton />}>
      <AdminContent />
    </Suspense>
  );
}

async function AdminContent() {
  const user = await requireUser();
  if (!(await isInstanceAdmin(user.id))) notFound();
  return (
    <div className="space-y-6">
      <AdminDashboard
        initial={await adminOverview(user.id)}
        checklist={<AdminSetupChecklist userId={user.id} />}
        status={
          <>
            <AdminInstanceHealth />
            <RecoveryCard />
            <div className="flex justify-end">
              <div className="flex flex-wrap gap-2">
                <Link href="/admin/grafts" className={buttonVariants({ variant: "outline", size: "sm" })}>
                  Apps
                </Link>
                <Link href="/admin/backups" className={buttonVariants({ variant: "outline", size: "sm" })}>
                  Backups
                </Link>
                <Link href="/admin/signups" className={buttonVariants({ variant: "outline", size: "sm" })}>
                  Sign-ups and mail
                </Link>
                <Link href="/admin/users" className={buttonVariants({ variant: "outline", size: "sm" })}>
                  Accounts and bans
                </Link>
              </div>
            </div>
          </>
        }
      />
      <AdminAdministrators />
    </div>
  );
}
