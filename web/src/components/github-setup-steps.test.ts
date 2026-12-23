import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({ default: ({ children, href }: { children: unknown; href: string }) => createElement("a", { href }, children as never) }));
import {
  CredentialsStep,
  FirstBuildStep,
  PublishOutcome,
  firstUnfinished,
  publishAdvice,
  type StepId,
} from "@/components/github-setup-steps";

const render = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el).replace(/<!-- -->/g, "");
const none: Record<StepId, boolean> = { credentials: false, secrets: false, workflow: false, test: false, build: false };

describe("which step is open", () => {
  it("is the first step Egg cannot confirm", () => {
    expect(firstUnfinished(none)).toBe("credentials");
    expect(firstUnfinished({ ...none, credentials: true })).toBe("secrets");
    expect(firstUnfinished({ ...none, credentials: true, secrets: true, workflow: true })).toBe("test");
  });

  it("ends on the first build, which is never finished", () => {
    expect(firstUnfinished({ credentials: true, secrets: true, workflow: true, test: true, build: false })).toBe("build");
  });
});

describe("checking the build credentials", () => {
  it("shows a read error and keeps the replacement confirmation", () => {
    const out = render(
      createElement(CredentialsStep, {
        busy: false,
        error: null,
        loadError: "Could not check build credentials.",
        days: undefined,
        status: null,
        replacing: true,
        onMake: () => undefined,
        confirmSlot: createElement("button", { type: "button" }, "Make new credentials"),
      })
    );

    expect(out).toContain('role="alert"');
    expect(out).toContain("Could not check build credentials.");
    expect(out).toContain("Make new credentials");
    expect(out).not.toContain(">Make credentials</button>");
  });
});

describe("adding the workflow file", () => {
  it("routes permission and provider errors to the intended manual workflow path", () => {
    expect(publishAdvice({ code: "permission_missing", message: "" }).manual).toBe(true);
    expect(publishAdvice({ code: "rate_limited", message: "" }).manual).toBe(false);
    expect(publishAdvice({ code: "github_error", message: "" }).manual).toBe(true);
  });

  it("links an opened pull request safely", () => {
    const out = render(
      createElement(PublishOutcome, {
        result: { status: "opened", branch: "egg/add-workflow", base: "main", pullRequestUrl: "https://github.com/sam/recipe-api/pull/7" },
      })
    );
    expect(out).toContain('href="https://github.com/sam/recipe-api/pull/7"');
    expect(out).toContain('rel="noopener noreferrer"');
  });
});

describe("the connection test and the first build", () => {
  it("links the workflow runs and the deployments, and reports only the latest known state", () => {
    const out = render(createElement(FirstBuildStep, { slug: "recipe-api", repo: "sam/recipe-api", branch: "main", state: "error", autoDeploy: true }));
    expect(out).toContain("actions/workflows/egg.yml");
    expect(out).toContain("Run workflow");
    expect(out).toContain('href="/projects/recipe-api/deployments"');
    expect(out).toContain("Latest deployment: failed.");
  });

  it("does not invent a link when the repository is unknown", () => {
    const out = render(createElement(FirstBuildStep, { slug: "p", repo: null, branch: "main", state: null, autoDeploy: true }));
    expect(out).not.toContain("github.com");
    expect(out).toContain("Nothing has been deployed yet.");
  });
});
