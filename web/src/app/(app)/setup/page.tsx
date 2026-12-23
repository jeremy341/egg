import Link from "next/link";
import { SetupClaimForm } from "@/components/setup-claim-form";
import { PageHeader } from "@/components/page-header";
import { Card } from "@/components/settings-ui";
import { requireUser } from "@/server/auth/current";
import { isInstanceAdmin } from "@/server/admin-identity";
import { instanceUnclaimed } from "@/server/instance-flags";

export const metadata = { title: "Set up this instance" };

// Reads the signed-in user or request data: render per request, never prerender.
export const instant = false;

export default async function SetupPage() {
  const user = await requireUser();
  const [unclaimed, admin] = await Promise.all([instanceUnclaimed(), isInstanceAdmin(user.id)]);

  return (
    <div className="mx-auto w-full max-w-2xl space-y-6">
      <PageHeader title="Set up this instance" description="The first person to prove they run the server becomes its administrator." />
      {unclaimed ? (
        <Card
          id="claim-heading"
          title="Claim this instance"
          description="Enter the setup token. It is the SETUP_TOKEN you set, or the one Egg printed in the server log when it started."
        >
          <SetupClaimForm />
        </Card>
      ) : (
        <Card id="claimed-heading" title="This instance already has an administrator">
          <p className="text-muted-foreground">
            {admin ? "You are an administrator." : "Ask an administrator if you need admin access."}
            {admin ? (
              <>
                {" "}
                <Link href="/admin" className="link">Open the admin area</Link>.
              </>
            ) : null}
          </p>
        </Card>
      )}
    </div>
  );
}
