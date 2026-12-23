import { Suspense } from "react";
import { notFound } from "next/navigation";
import { ContainerContentsClient, type ContainerImportCandidate } from "@/components/container-contents";
import { ContainerSkeleton } from "@/components/container-skeleton";
import { requireUser } from "@/server/auth/current";
import { isInstanceAdmin } from "@/server/admin-identity";
import { getInventory, type Inventory } from "@/server/inventory";
import { HttpError } from "@/server/http";
import { deploymentViews } from "@/server/queries";
import { listServers } from "@/server/servers";
import { serverAddress } from "@/lib/site";

type Props = { params: Promise<{ serverId: string }> };

export const metadata = { title: "Container contents" };

export default function ContainerContentsPage({ params }: Props) {
  return (
    <Suspense fallback={<ContainerSkeleton />}>
      <Content params={params} />
    </Suspense>
  );
}

async function Content({ params }: Props) {
  const { serverId } = await params;
  const user = await requireUser();
  const server = (await listServers(user.id)).find((candidate) => candidate.id === serverId);
  if (!server) notFound();

  const [inventoryResult, isAdmin] = await Promise.all([
    getInventory(user.id, serverId)
      .then((inventory) => ({ inventory, error: null as string | null }))
      .catch((error: unknown) => ({
        inventory: null as Inventory | null,
        error: error instanceof HttpError ? error.message : "Could not read the container.",
      })),
    isInstanceAdmin(user.id),
  ]);

  let importCandidates: ContainerImportCandidate[] = [];
  let importCandidateError: string | null = null;
  const inventory = inventoryResult.inventory;
  const hasUnmanagedService = inventory?.orphans.some(
    (item) => item.notOurs === true && item.kind === "service" && !item.id.startsWith("egg-")
  );

  if (inventory && hasUnmanagedService) {
    try {
      const byProject = await Promise.all(
        inventory.projects.map((project) => deploymentViews(user.id, { projectId: project.projectId, limit: 500 }))
      );
      importCandidates = inventory.projects.flatMap((project, index) => {
        const deployments = byProject[index] ?? [];
        const hasProduction = deployments.some((deployment) => deployment.env === "production" && deployment.isCurrent);
        if (hasProduction) return [];
        const visiblePreviews = new Set(
          project.previews
            .filter((preview) => preview.state === "running")
            .map((preview) => `${preview.branch}\u0000${preview.port}`)
        );
        return deployments
          .filter((deployment) =>
            deployment.env === "preview" &&
            deployment.rawState === "ready" &&
            !deployment.cleanedUp &&
            deployment.sha !== null &&
            deployment.port !== project.port &&
            visiblePreviews.has(`${deployment.branch}\u0000${deployment.port}`)
          )
          .map((deployment) => ({
            candidateId: deployment.id,
            projectId: project.projectId,
            projectName: project.name,
            branch: deployment.branch,
            sha: deployment.sha!,
            port: deployment.port,
          }));
      });
    } catch {
      importCandidateError = "Egg could not load preview releases for import. Refresh the page and try again.";
    }
  }

  return (
    <ContainerContentsClient
      serverId={serverId}
      serverLabel={inventory?.serverName ?? serverAddress(server)}
      inventory={inventory}
      inventoryError={inventoryResult.error}
      importCandidates={importCandidates}
      importCandidateError={importCandidateError}
      isAdmin={isAdmin}
    />
  );
}
