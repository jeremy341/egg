import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ProjectView } from "@/server/queries";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }), usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({ default: ({ children, ...rest }: { children: unknown; href: string }) => createElement("a", rest, children as never) }));
import { ConnectFlow } from "@/components/connect-flow";
import { ProjectSettings } from "@/components/project-settings";

const project = {
  id: "p1", slug: "recipe-api", name: "recipe-api", repo: "sam/recipe-api", repoUrl: "https://github.com/sam/recipe-api", branch: "main",
  runtime: "node", startCommand: null, port: 3000, healthPath: "/", autoDeploy: true, buildLocation: "github", hookActive: false,
  hookCreatedAt: null, notify: null, serverId: "s1", nestUsername: "sam", domains: [], state: null, lastCommit: null, lastSha: null,
  lastShaFull: null, lastAge: null, latestDeploymentId: null, monitor: "unknown", monitorSince: null, analyticsKey: null, statusUrl: null,
  homepageFeed: false, homepageFeedPossible: false,
} as unknown as ProjectView;

const render = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el).replace(/<!-- -->/g, "");

describe("the connect flow", () => {
  const out = render(createElement(ConnectFlow, { servers: [] }));
  it("keeps the warning that the key gives the same access as a login", () => {
    expect(out).toContain("This key gives Egg the same access as your own login");
  });
});

describe("the project settings page", () => {
  const out = render(createElement(ProjectSettings, { project, env: [] }));
  it("shortens the variables and danger descriptions and links the variables to the docs", () => {
    expect(out).toContain("Stored encrypted. Values are never shown again.");
    expect(out).not.toContain("written to your server when you deploy");
    expect(out).toContain("Removes the project from Egg. The lists below show what goes and what stays.");
    expect(out).toContain('href="/docs/env"');
    expect(out).toContain("Learn more");
  });
  it("still holds the build choice with GitHub Actions saved", () => {
    expect(out).toContain('name="build-location"');
    expect(out).toContain("Builds run on GitHub Actions.");
  });
});
