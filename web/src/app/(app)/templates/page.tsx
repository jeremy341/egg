import { PageHeader } from "@/components/page-header";
import { runtimeLabel } from "@/components/hosting-options";
import { TemplatesView } from "@/components/templates-view";
import { buildTemplateProjectInput } from "@/server/api-v1-templates";
import { requireUser } from "@/server/auth/current";
import { listProjects } from "@/server/projects";
import { serverViews } from "@/server/queries";
import { APP_TEMPLATES, type AppTemplate } from "@/server/templates";

export const metadata = { title: "Templates" };

// Reads the signed-in user or request data: render per request, never prerender.
export const instant = false;

/** Where a person can read the starter's code, down to its folder. */
function sourceOf(template: AppTemplate) {
  const repo = template.repoUrl.replace(/\.git$/, "");
  const name = repo.replace("https://github.com/", "");
  return template.rootDir === "."
    ? { sourceName: name, sourceUrl: repo }
    : { sourceName: name, sourceUrl: `${repo}/tree/${template.branch}/${template.rootDir}` };
}

export default async function TemplatesPage() {
  const user = await requireUser();
  const [servers, projects] = await Promise.all([serverViews(user.id), listProjects(user.id)]);
  const templates = APP_TEMPLATES.map((template) => ({
    slug: template.slug,
    name: template.name,
    description: template.description,
    runtimeName: runtimeLabel(template.runtime),
    ...sourceOf(template),
    // The same mapping the API uses; createProject validates it again when it is sent.
    project: buildTemplateProjectInput({ template: template.slug, serverId: "" }),
    port: template.port,
  }));

  return (
    <div className="motion-enter">
      <PageHeader
        title="Templates"
        description="Start from a working app. Pick one, choose a server and a name, and Egg deploys it."
      />
      <TemplatesView
        templates={templates}
        servers={servers.map((s) => ({ id: s.id, host: s.host, nestUsername: s.nestUsername }))}
        projects={projects.map((p) => ({ slug: p.slug, serverId: p.serverId, listenPort: p.listenPort }))}
      />
    </div>
  );
}
