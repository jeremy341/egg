import type { Inventory, OrphanEntry, ProjectEntry, OtherPort } from "@/server/inventory";

export type ContainerContentsView = {
  managedProjects: ProjectEntry[];
  managedPreviews: Array<{ project: ProjectEntry; preview: ProjectEntry["previews"][number] }>;
  managedLeftovers: OrphanEntry[];
  unmanagedItems: OrphanEntry[];
  missingProjects: ProjectEntry[];
  otherPorts: OtherPort[];
  isEmpty: boolean;
};

/** Group the inventory without guessing ownership beyond the probe's marker. */
export function groupContainerContents(inventory: Inventory): ContainerContentsView {
  const managedProjects = inventory.projects.filter((project) => project.service !== null);
  const managedPreviews = inventory.projects.flatMap((project) =>
    project.previews.map((preview) => ({ project, preview }))
  );
  const missingProjects = inventory.projects.filter((project) => project.service === null);
  const unmanagedItems = inventory.orphans.filter((item) => item.notOurs === true);
  const managedLeftovers = inventory.orphans.filter((item) => item.notOurs !== true);

  return {
    managedProjects,
    managedPreviews,
    managedLeftovers,
    unmanagedItems,
    missingProjects,
    otherPorts: inventory.otherPorts,
    isEmpty:
      managedProjects.length === 0 &&
      missingProjects.length === 0 &&
      managedLeftovers.length === 0 &&
      unmanagedItems.length === 0 &&
      inventory.otherPorts.length === 0 &&
      inventory.portsKnown,
  };
}
