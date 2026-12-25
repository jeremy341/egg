import { Suspense } from "react";
import { notFound } from "next/navigation";
import { ContainerContentsClient } from "@/components/container-contents";
import { ContainerSkeleton } from "@/components/container-skeleton";
import { requireUser } from "@/server/auth/current";
import { isInstanceAdmin } from "@/server/admin-identity";
import { getInventory, type Inventory } from "@/server/inventory";
import { HttpError } from "@/server/http";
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

  const inventory = inventoryResult.inventory;

  return (
    <ContainerContentsClient
      serverId={serverId}
      serverLabel={inventory?.serverName ?? serverAddress(server)}
      inventory={inventory}
      inventoryError={inventoryResult.error}
      isAdmin={isAdmin}
    />
  );
}
