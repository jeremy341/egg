import { describe, expect, it } from "vitest";
import type { Inventory, OrphanEntry, ProjectEntry } from "@/server/inventory";
import { groupContainerContents } from "@/lib/container-contents-view";

const project = (projectId: string, service: ProjectEntry["service"]): ProjectEntry => ({
  projectId,
  slug: projectId,
  name: projectId,
  port: 3000,
  service,
  folderKb: null,
  portStatus: "free",
  previews: [],
});

const orphan = (overrides: Partial<OrphanEntry> = {}): OrphanEntry => ({
  id: "outside.service",
  kind: "service",
  slug: "outside",
  state: "running",
  detail: null,
  unitFile: null,
  execStart: null,
  sizeKb: null,
  ports: [],
  removable: false,
  ...overrides,
});

const inventory = (overrides: Partial<Inventory> = {}): Inventory => ({
  serverId: "server-1",
  serverName: "nest.example",
  checkedAt: "2026-12-16T10:00:00.000Z",
  disk: null,
  portsKnown: true,
  portsHaveProcesses: true,
  hasSystemctl: true,
  projects: [],
  orphans: [],
  otherPorts: [],
  ports: [],
  conflicts: [],
  ...overrides,
});

describe("groupContainerContents", () => {
  it("separates Egg-managed services, foreign items, and known projects with no service", () => {
    const managed = project("managed", {
      unit: "egg-managed.service",
      state: "running",
      detail: null,
      unitFile: null,
      execStart: null,
    });
    const missing = project("missing", null);
    const preview = {
      unit: "egg-missing-pv-deadbeef.service",
      state: "running" as const,
      detail: null,
      unitFile: null,
      execStart: null,
      branch: "preview/test",
      port: 3401,
    };
    missing.previews.push(preview);
    const managedLeftover = orphan({ id: "egg-old.service", slug: "old", removable: true });
    const foreignService = orphan({ id: "custom.service", slug: "custom", notOurs: true });
    const foreignFolder = orphan({ id: "data", kind: "folder", state: null, notOurs: true });
    const port = { port: 8088, addresses: ["0.0.0.0"], process: "node", pid: 73 };

    const view = groupContainerContents(inventory({
      projects: [managed, missing],
      orphans: [managedLeftover, foreignService, foreignFolder],
      otherPorts: [port],
    }));

    expect(view.managedProjects).toEqual([managed]);
    expect(view.managedPreviews).toEqual([{ project: missing, preview }]);
    expect(view.managedLeftovers).toEqual([managedLeftover]);
    expect(view.unmanagedItems).toEqual([foreignService, foreignFolder]);
    expect(view.missingProjects).toEqual([missing]);
    expect(view.otherPorts).toEqual([port]);
    expect(view.isEmpty).toBe(false);
  });

  it("only calls a confirmed empty inventory empty when port inspection succeeded", () => {
    expect(groupContainerContents(inventory()).isEmpty).toBe(true);
    expect(groupContainerContents(inventory({ portsKnown: false })).isEmpty).toBe(false);
  });
});
