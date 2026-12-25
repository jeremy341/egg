import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ProjectView } from "@/server/queries";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));
vi.mock("next/link", () => ({ default: ({ children, ...rest }: { children: unknown; href: string }) => createElement("a", rest, children as never) }));
import { ProjectSettings } from "@/components/project-settings";

const render = (over: Partial<ProjectView> = {}, currentDeploymentId: string | null = null) => {
  const project = {
    id: "p1", slug: "recipe-api", name: "Recipe API", repo: "sam/recipe-api", repoUrl: "https://github.com/sam/recipe-api",
    branch: "main", runtime: "node", workloadKind: "web", deploymentMode: "native", listenPort: 3000, healthPath: "/",
    healthTimeoutSeconds: 3, healthIntervalSeconds: null, healthDeployIntervalSeconds: 1, healthDeployWaitSeconds: 45, failuresBeforeDown: 2, stoppedAt: null,
    startCommand: null, autoDeploy: true, domains: ["recipes.example.org"], serverId: "s1", serverHost: "nest.example.org",
    nestUsername: "sam", dockerfilePath: null, composeFilePath: null, composeService: null, containerPort: null,
    buildLocation: "container", state: null, deletionProtected: false, hookActive: false, notify: null, statusUrl: null,
    homepageFeed: false, homepageFeedPossible: true, ...over,
  } as unknown as ProjectView;
  return renderToStaticMarkup(createElement(ProjectSettings, { project, env: [], currentDeploymentId }));
};

/** The <details> opening tags around the element with this id, outermost first. */
function disclosuresAround(html: string, id: string): string[] {
  const at = html.indexOf(` id="${id}"`);
  expect(at, `#${id} is on the page`).toBeGreaterThan(-1);
  const open: string[] = [];
  for (const [tag] of html.slice(0, at).matchAll(/<details[^>]*>|<\/details>/g)) {
    if (tag === "</details>") open.pop();
    else open.push(tag);
  }
  return open;
}

const isOpen = (tag: string) => tag.includes(' open=""');

describe("project settings", () => {
  it("keeps everyday settings, the post-creation anchor and the danger zone out in the open", () => {
    const html = render();
    for (const id of ["ps-branch", "env-key", "run-heading", "builds-heading", "members-heading", "cleanup-project-heading", "protection-heading", "danger-heading", "del-confirm"]) {
      expect(disclosuresAround(html, id), id).toEqual([]);
    }
    expect(html.indexOf("Deploy automatically on push")).toBeLessThan(html.indexOf("<details"));
    expect(html.indexOf('href="https://recipes.example.org"')).toBeLessThan(html.indexOf("<details"));
  });

  it("folds rarely changed settings away, closed, with every section link still on the page", () => {
    const html = render();
    for (const id of ["ps-port", "ps-start", "ps-health", "ps-health-timeout", "ps-health-interval", "ps-health-wait", "ps-health-pause", "power-heading", "ps-workload", "hook-heading", "jobs-heading", "notify-heading", "alerts-heading", "status-page-heading", "homepage-feed-heading", "db-backup-heading", "score-preview-heading"]) {
      const around = disclosuresAround(html, id);
      expect(around, id).toHaveLength(1);
      expect(isOpen(around[0]), id).toBe(false);
    }
  });

  it("opens the build settings when a field inside them is invalid", () => {
    // Dockerfile mode with no container port cannot be saved.
    const html = render({ deploymentMode: "dockerfile" });
    const around = disclosuresAround(html, "ps-container-port");
    expect(around).toHaveLength(1);
    expect(isOpen(around[0])).toBe(true);
    expect(isOpen(disclosuresAround(html, "hook-heading")[0])).toBe(false);
  });

  it("shows a worker only the check interval, and keeps a value set through the API", () => {
    const html = render({ workloadKind: "worker", domains: [], healthIntervalSeconds: 90 });
    expect(html).toContain('<option value="90" selected="">Every 90 seconds</option>');
    expect(html).not.toContain("ps-health-timeout");
    expect(html).not.toContain("ps-health-wait");
  });

  it("offers to stop a live app, to start a stopped one, and neither before the first deployment", () => {
    expect(render({}, "dep_1")).toContain(">Stop app<");
    const stopped = render({ stoppedAt: "2026-12-01T00:00:00.000Z" }, "dep_1");
    expect(stopped).toContain("This app is stopped");
    expect(stopped).toContain(">Start app<");
    expect(stopped).not.toContain(">Stop app<");
    expect(render()).toContain("there is nothing to stop");
  });

  it("says that only Start runs a stopped app, and no longer says a deploy does", () => {
    const html = render({}, "dep_1");
    expect(html).toContain("Only Start runs it again");
    expect(html).not.toContain("starts it again");
  });

  it("says so when a web project has no domain, and shows no address for a worker", () => {
    expect(render({ domains: [] })).toContain("No domain yet.");
    expect(render({ workloadKind: "worker", domains: [] })).not.toContain("Web address");
  });
});
