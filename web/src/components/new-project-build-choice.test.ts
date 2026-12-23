import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));
vi.mock("next/link", () => ({ default: ({ children, ...rest }: { children: unknown; href: string }) => createElement("a", rest, children as never) }));
import { Configure } from "@/components/new-project-flow";

const servers = [{ id: "s1", host: "hackclub.app", nestUsername: "sam", status: "connected" }];
const render = (installationId: number | null) =>
  renderToStaticMarkup(
    createElement(Configure, {
      source: { repoUrl: "https://github.com/sam/recipe-api", repoFullName: installationId ? "sam/recipe-api" : null, installationId, branch: "main", sourceProvider: installationId ? "github" : "generic", providerConnectionId: null },
      servers,
      onBack: () => {},
    })
  ).replace(/<!-- -->/g, "");

const checked = (out: string) =>
  [...out.matchAll(/<input[^>]*type="radio"[^>]*>/g)].filter((m) => /checked=""/.test(m[0])).map((m) => /value="([^"]+)"/.exec(m[0])?.[1]);

describe("How should Egg build it? in the new project flow", () => {
  const out = render(42);

  it("preselects GitHub Actions and tags it Recommended with the reason, and keeps Build on Nest easy to find", () => {
    expect(checked(out)).toEqual(["github"]);
    expect(out).toContain("Recommended");
    expect(out).toContain("Builds on GitHub&#x27;s machines, so your Nest container only runs the app.");
    expect(out).toContain("Build on Nest");
    expect(out).toContain("Runs on your container under a memory and CPU cap.");
  });

  it("offers no choice for a pasted public URL, which has no GitHub app link, and keeps the Deploy button", () => {
    const pasted = render(null);
    expect(pasted).not.toContain("How should Egg build it?");
    expect(pasted).not.toContain("np-build-location");
    expect(pasted).toMatch(/>Deploy</);
    expect(pasted).not.toContain("Create and set up builds");
  });
});
