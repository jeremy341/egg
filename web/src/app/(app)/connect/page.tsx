import { ConnectFlow } from "@/components/connect-flow";
import { requireUser } from "@/server/auth/current";
import { serverViews } from "@/server/queries";

export const metadata = { title: "Connect a server" };

// Reads the signed-in user or request data: render per request, never prerender.
export const instant = false;

export default async function ConnectPage() {
  const user = await requireUser();
  return <ConnectFlow servers={await serverViews(user.id)} />;
}
