import { Suspense } from "react";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { ImportApp } from "@/components/import-app";
import { GenericSkeleton } from "@/components/skeletons/generic";
import { requireUser } from "@/server/auth/current";
import { isFreshAuth } from "@/server/auth/session";
import { readSessionToken } from "@/server/auth/session-cookie";
import { importIsExecuting, listImportPreviews, listImportProjects } from "@/server/import-setup";
import { listServers } from "@/server/servers";
import { serverAddress } from "@/lib/site";

type Props = {
  params: Promise<{ serverId: string }>;
  searchParams: Promise<{ project?: string | string[] }>;
};

export const metadata = { title: "Import a running app" };

export default function ImportAppPage(props: Props) {
  return (
    <Suspense fallback={<GenericSkeleton />}>
      <Content {...props} />
    </Suspense>
  );
}

async function Content({ params, searchParams }: Props) {
  const [{ serverId }, query, user] = await Promise.all([params, searchParams, requireUser()]);
  const server = (await listServers(user.id)).find((candidate) => candidate.id === serverId);
  if (!server) notFound();

  const projects = await listImportProjects(user.id, server.id);
  const project = projects.find((candidate) => candidate.slug === query.project) ?? null;
  const [previews, executing, signInFresh] = project
    ? await Promise.all([
        listImportPreviews(user.id, project.id),
        importIsExecuting(user.id, project.id),
        isFreshAuth(readSessionToken((await cookies())), undefined, user.id),
      ])
    : [[], false, false];

  return (
    <ImportApp
      // A different project starts the steps again.
      key={project?.id ?? "choose"}
      serverId={server.id}
      serverLabel={serverAddress(server)}
      projects={projects}
      project={project}
      previews={previews}
      executing={executing}
      signInFresh={signInFresh}
    />
  );
}
