import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ProjectView } from "@/server/queries";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));
vi.mock("next/link", () => ({ default: ({ children, ...rest }: { children: unknown; href: string }) => createElement("a", rest, children as never) }));
import { GithubBuildCard } from "@/components/github-build-card";

const project = (buildLocation: "container" | "github") =>
  ({ id: "p1", slug: "recipe-api", repo: "sam/recipe-api", repoUrl: "https://github.com/sam/recipe-api", branch: "main", buildLocation, autoDeploy: true, state: null }) as unknown as ProjectView;
const html = (loc: "container" | "github") => renderToStaticMarkup(createElement(GithubBuildCard, { project: project(loc) })).replace(/<!-- -->/g, "");

/** The value of every checked radio, whatever order the attributes come in. */
const checkedValues = (out: string) =>
  [...out.matchAll(/<input[^>]*type="radio"[^>]*>/g)].filter((m) => /checked=""/.test(m[0])).map((m) => /value="([^"]+)"/.exec(m[0])?.[1]);

describe("the Where Builds Run card", () => {
  it("is a labelled section with one radio group of two real radios, the saved one checked", () => {
    const out = html("container");
    expect(out).toContain('aria-labelledby="builds-heading"');
    expect(out).toContain("<legend");
    expect(out.match(/type="radio"/g)).toHaveLength(2);
    expect(out.match(/name="build-location"/g)).toHaveLength(2);
    expect(checkedValues(out)).toEqual(["container"]);
    // Nothing to set up while builds run on the container, and the saved value is stated.
    expect(out).not.toContain("Make credentials");
    expect(out).not.toContain("Test connection");
    expect(out).toContain("Builds run on your Nest container. Applies to the next deployment.");
  });

  it("never checks a different option than the saved one, so opening the card changes nothing", () => {
    expect(checkedValues(html("container"))).toEqual(["container"]);
    expect(checkedValues(html("github"))).toEqual(["github"]);
    // Saving is a button that is disabled until the choice differs from the saved value.
    expect(html("container")).toMatch(/<button[^>]*disabled=""[^>]*>[^<]*Save/);
  });

  it("links the first build to the workflow on GitHub and to the project's deployments", () => {
    const out = html("github");
    expect(out).toContain('href="https://github.com/sam/recipe-api/actions/workflows/egg.yml"');
    expect(out).toContain('href="/projects/recipe-api/deployments"');
    expect(out).toContain("Nothing has been deployed yet.");
  });
});
