// CLI group "projects". Orchard source files: project.
// Each export is consumed by web/scripts/egg-cli.mjs. Owned by one child at a time.
// commands: registry entries { name, args, options?, required?, description, runner }.
// runners: async (nest, args, flags, out, deps, fail, kit) => void. Use kit for printData, table, clean, dash, json, redactSecrets, UsageError, Failure.
// optionTypes: { "option-name": "flag" | "value" } for options this group adds.
export const commands = [
  {
    name: "projects move destinations",
    args: ["project-id"],
    description: "List places this project can be moved to.",
    runner: "projectMoveDestinations",
  },
  {
    name: "projects move preview",
    args: ["project-id", "organization-id-or-personal"],
    description: "Show who would gain or lose access and return a confirmation digest.",
    runner: "projectMovePreview",
  },
  {
    name: "projects move confirm",
    args: ["project-id", "organization-id-or-personal"],
    required: ["digest"],
    options: ["digest"],
    description: "Apply a previewed project move with its confirmation digest.",
    runner: "projectMoveConfirm",
  },
  {
    name: "projects import inspect",
    args: ["project-id"],
    description: "Find existing services on the project's container that can be inspected for import.",
    runner: "projectImportInspect",
  },
  {
    name: "projects import plan",
    args: ["project-id", "unit", "preview-id"],
    description: "Prepare an import plan. Confirm the cutover in the Egg dashboard after signing in again.",
    runner: "projectImportPlan",
  },
  {
    name: "projects import status",
    args: ["project-id", "plan-id"],
    description: "Show the state of an import plan.",
    runner: "projectImportStatus",
  },
  {
    name: "projects purge",
    args: ["project"],
    required: ["confirm"],
    options: ["confirm"],
    description: "Delete a project and its server resources after confirming its exact name.",
    runner: "projectsPurge",
  },
];

const moveDestination = (value) => value === "personal" ? null : value;

export const runners = {
  async projectMoveDestinations(nest, [id], flags, out, deps, _fail, kit) {
    const data = await nest.listProjectMoveDestinations(id);
    return kit.printData(data, flags, deps, out, kit.json);
  },

  async projectMovePreview(nest, [id, destination], flags, out, deps, _fail, kit) {
    const data = await nest.previewProjectMove(id, moveDestination(destination));
    return kit.printData(data, flags, deps, out, kit.json);
  },

  async projectMoveConfirm(nest, [id, destination], flags, out, deps, _fail, kit) {
    const data = await nest.moveProject(id, moveDestination(destination), flags.digest);
    return kit.printData(data, flags, deps, out, kit.json);
  },

  async projectImportInspect(nest, [id], flags, out, deps, _fail, kit) {
    const data = await nest.findRunningApp(id);
    return kit.printData(data, flags, deps, out, kit.json);
  },

  async projectImportPlan(nest, [id, unit, candidateId], flags, out, deps, _fail, kit) {
    const data = await nest.planAppImport(id, { unit, candidateId });
    return kit.printData(data, flags, deps, out, kit.json);
  },

  async projectImportStatus(nest, [id, planId], flags, out, deps, _fail, kit) {
    const data = await nest.getAppImportStatus(id, planId);
    return kit.printData(data, flags, deps, out, kit.json);
  },

  async projectsPurge(nest, [slug], flags, out, deps, fail, kit) {
    const { projects } = await nest.listProjects();
    const project = projects.find((candidate) => candidate.slug === slug) ?? projects.find((candidate) => candidate.id === slug);
    if (!project) throw new kit.Failure(`No project with the slug or id "${slug}".`);
    if (flags.confirm !== project.name) throw new kit.UsageError(`Pass --confirm with the exact project name: ${project.name}`);

    const data = await nest.deleteProject(project.id, flags.confirm, { removeFromServer: true });
    return kit.printData(data, flags, deps, out, () => `Deleted project ${project.slug} and its server resources. The project can be restored from Recently deleted in the dashboard for 30 days.\n`);
  },
};

export const optionTypes = { digest: "value" };
