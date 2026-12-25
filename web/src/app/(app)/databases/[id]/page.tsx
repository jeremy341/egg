import { notFound } from "next/navigation";
import { DatabaseDetail } from "@/components/database-detail";
import { PageHeader } from "@/components/page-header";
import { DocsLink } from "@/components/settings-ui";
import { requireUser } from "@/server/auth/current";
import { getDatabase } from "@/server/databases";
import { HttpError } from "@/server/http";
import { projectViews } from "@/server/queries";

export const metadata = { title: "Database" };

// Reads the signed-in user or request data: render per request, never prerender.
export const instant = false;

type Props = { params: Promise<{ id: string }> };

export default async function DatabasePage({ params }: Props) {
  const user = await requireUser();
  const { id } = await params;
  const db = await getDatabase(user.id, id).catch((e: unknown) => {
    if (e instanceof HttpError && e.status === 404) notFound();
    throw e;
  });
  const projects = (await projectViews(user.id)).filter((p) => p.serverId === db.serverId);

  return (
    <div className="motion-enter">
      <PageHeader
        title={db.name}
        description="One container on your server with its own data volume. No replicas and no point-in-time restore: dumps are how you go back."
        actions={<DocsLink href="/docs/databases" topic="databases" className="max-sm:hidden" />}
      />
      <DatabaseDetail db={db} projects={projects.map((p) => ({ id: p.id, name: p.name }))} />
    </div>
  );
}
