import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Inventory } from "@/server/inventory";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));
vi.mock("@/components/api", () => ({ api: vi.fn() }));

import { ContainerContentsClient } from "@/components/container-contents";

const inventory: Inventory = {
  serverId: "server-1",
  serverName: "nest.example",
  checkedAt: "2026-12-16T10:00:00.000Z",
  disk: null,
  portsKnown: true,
  portsHaveProcesses: true,
  hasSystemctl: true,
  projects: [
    {
      projectId: "p-running",
      slug: "running-app",
      name: "Running app",
      port: 3000,
      service: { unit: "egg-running-app.service", state: "running", detail: null, unitFile: null, execStart: null },
      folderKb: null,
      portStatus: "own",
      previews: [],
    },
    {
      projectId: "p-missing",
      slug: "missing-app",
      name: "Missing app",
      port: 3001,
      service: null,
      folderKb: null,
      portStatus: "free",
      previews: [],
    },
  ],
  orphans: [
    {
      id: "custom.service",
      kind: "service",
      slug: "custom",
      state: "running",
      detail: null,
      unitFile: null,
      execStart: null,
      sizeKb: null,
      ports: [8080],
      removable: false,
      notOurs: true,
    },
  ],
  otherPorts: [],
  ports: [],
  conflicts: [],
};

function render(overrides: Partial<Parameters<typeof ContainerContentsClient>[0]> = {}) {
  return renderToStaticMarkup(createElement(ContainerContentsClient, {
    serverId: "server-1",
    serverLabel: "nest.example",
    inventory,
    inventoryError: null,
    importCandidates: [],
    isAdmin: false,
    ...overrides,
  }));
}

describe("ContainerContentsClient", () => {
  it("renders the three inventory classifications and keeps unsupported imports read-only", () => {
    const html = render();

    expect(html).toContain("Managed by Egg");
    expect(html).toContain("Running app");
    expect(html).toContain("Found but not managed");
    expect(html).toContain("custom.service");
    expect(html).toContain("Known to Egg but missing");
    expect(html).toContain("Missing app");
    expect(html).toContain("No eligible Egg preview is available for import");
    expect(html).not.toContain("Prepare import");
  });

  it("surfaces the inventory loader's error message", () => {
    const html = render({ inventory: null, inventoryError: "The server refused the connection." });
    expect(html).toContain('role="alert"');
    expect(html).toContain("The server refused the connection.");
  });
});
