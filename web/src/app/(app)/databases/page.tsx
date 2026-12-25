import { DatabasesView } from "@/components/databases-view";
import { PageHeader } from "@/components/page-header";
import { DocsLink } from "@/components/settings-ui";
import { requireUser } from "@/server/auth/current";
import { listDatabases } from "@/server/databases";
import { projectViews, serverViews } from "@/server/queries";

export const metadata = { title: "Databases" };

// Reads the signed-in user or request data: render per request, never prerender.
export const instant = false;

type Props = { searchParams: Promise<{ project?: string }> };

export default async function DatabasesPage({ searchParams }: Props) {
  const user = await requireUser();
  const [{ project }, databases, projects, servers] = await Promise.all([
    searchParams,
    listDatabases(user.id),
    projectViews(user.id),
    serverViews(user.id),
  ]);
  const running = databases.filter((d) => d.state === "running").length;

  return (
    <div className="motion-enter">
      <PageHeader
        title="Databases"
        description={
          databases.length > 0
            ? `${databases.length} ${databases.length === 1 ? "database" : "databases"}, ${running} running.`
            : "Postgres or Redis on your own server, connected to your app in one step."
        }
        actions={<DocsLink href="/docs/databases" topic="databases" className="max-sm:hidden" />}
      />
      <DatabasesView
        initial={databases}
        servers={servers.map((s) => ({ id: s.id, host: s.host, nestUsername: s.nestUsername }))}
        projects={projects.map((p) => ({ id: p.id, name: p.name, slug: p.slug, serverId: p.serverId }))}
        preselectProject={project ?? null}
      />
    </div>
  );
}
