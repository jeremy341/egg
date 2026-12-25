import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ImportProject } from "@/server/import-setup";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }) }));
vi.mock("@/components/api", () => ({ api: vi.fn(), apiErrorCode: vi.fn() }));

import { ImportApp } from "@/components/import-app";

const project: ImportProject = {
  id: "p1",
  slug: "blog",
  name: "Blog",
  repo: "me/blog",
  port: 3000,
  productionBranch: "main",
  blocked: null,
};

function render(overrides: Partial<Parameters<typeof ImportApp>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(ImportApp, {
      serverId: "s1",
      serverLabel: "me.hackclub.app",
      projects: [project],
      project,
      previews: [],
      executing: false,
      signInFresh: true,
      ...overrides,
    })
  ).replaceAll("&#x27;", "'");
}

describe("ImportApp", () => {
  it("offers the projects that can take over and says why the others cannot", () => {
    const html = render({ project: null, projects: [project, { ...project, id: "p2", slug: "bot", name: "Bot", blocked: "Background workers cannot be imported." }] });
    expect(html).toContain('href="/container/s1/import?project=blog"');
    expect(html).not.toContain('href="/container/s1/import?project=bot"');
    expect(html).toContain("Background workers cannot be imported.");
  });

  it("points to New project when there is nothing to choose", () => {
    const html = render({ project: null, projects: [] });
    expect(html).toContain("No project is ready for an import");
    expect(html).toContain('href="/new"');
  });

  it("walks through three steps and keeps the check off until the first two are done", () => {
    const html = render();
    expect(html).toContain("1. Find the running app");
    expect(html).toContain("git push origin HEAD:refs/heads/egg-import");
    expect(html).toContain("Finish step 1 first.");
    expect(html).not.toContain("Switch to Egg");
  });

  it("shows ready, building and failed test copies", () => {
    const html = render({
      previews: [
        { id: "d1", branch: "egg-import", sha: "abcdef1234", port: 20001, state: "ready" },
        { id: "d2", branch: "next", sha: null, port: 20002, state: "working" },
        { id: "d3", branch: "bad", sha: null, port: 20003, state: "failed" },
      ],
    });
    expect(html).toContain("egg-import · abcdef1 · port 20001");
    expect(html).toContain('href="/projects/blog/deployments/d2"');
    expect(html).toContain('href="/projects/blog/deployments/d3"');
  });

  it("asks for a sign-in that is not fresh and returns to the same project", () => {
    expect(render()).not.toContain("Confirm sign-in");
    expect(render({ signInFresh: false })).toContain(
      `/api/auth/reauth?next=${encodeURIComponent("/container/s1/import?project=blog")}`
    );
  });

  it("offers no steps for a project that cannot be used, and warns about an unfinished switch", () => {
    const blocked = render({ project: { ...project, blocked: "Already has a production release in Egg." } });
    expect(blocked).toContain("Already has a production release in Egg.");
    expect(blocked).not.toContain("1. Find the running app");
    expect(render({ executing: true })).toContain("running or stopped half way");
  });
});
