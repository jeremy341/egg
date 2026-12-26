import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

/** Answers by URL. Anything not listed never answers. */
let answers: Record<string, unknown> = {};
const pushed: string[] = [];

vi.mock("@/components/api", () => ({
  api: (url: string) => (url in answers ? Promise.resolve(answers[url]) : new Promise(() => {})),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {}, push: (href: string) => pushed.push(href) }) }));
vi.mock("next/link", () => ({ default: ({ children, ...rest }: { children?: ReactNode }) => createElement("a", rest, children) }));
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, loading, ...rest }: { children?: ReactNode; loading?: boolean; render?: unknown }) =>
    createElement("button", { ...rest, render: undefined, "data-loading": String(Boolean(loading)) } as object, children),
  buttonVariants: () => "",
}));
vi.mock("@/components/ui/tooltip", () => {
  const Pass = ({ children, render }: { children?: ReactNode; render?: { props: object } }) =>
    render ? createElement("button", render.props as object, children) : createElement("span", null, children);
  return { Tooltip: ({ children }: { children?: ReactNode }) => children, TooltipTrigger: Pass, TooltipContent: () => null };
});
vi.mock("@/components/ui/dialog", () => {
  const Pass = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? createElement("div", { id: "dialog" }, children) : null),
    DialogContent: Pass, DialogTitle: Pass, DialogDescription: Pass, DialogClose: () => null,
  };
});

import { DeployButton } from "@/components/deploy-button";
import { Configure, NewProjectFlow } from "@/components/new-project-flow";
import { NewImageApp } from "@/components/new-image-app";
import { RollbackButton } from "@/components/rollback-button";
import { TemplatesView } from "@/components/templates-view";
import { keptPage } from "@/components/test/kept-page";

afterEach(() => {
  answers = {};
  pushed.length = 0;
});

type Page = Awaited<ReturnType<typeof keptPage>>;
const loading = (page: Page, label: string) =>
  page.find((n) => n.nodeName === "BUTTON" && n.textContent.includes(label), label).getAttribute("data-loading") === "true";
/** Navigate away, then come back with Back. */
const leaveAndReturn = async (page: Page) => {
  await page.hide();
  await page.show();
};

describe("buttons that move to the new deployment", () => {
  it("deploy is idle again after Back", async () => {
    answers = { "/api/projects/p1/deploy": { deployment: { id: "d1" } } };
    const page = await keptPage(createElement(DeployButton, { projectId: "p1", projectSlug: "shop" }));
    await page.click(page.byText("button", "Deploy"));
    expect(loading(page, "Starting…")).toBe(true);
    await leaveAndReturn(page);
    expect(loading(page, "Deploy")).toBe(false);
    await page.unmount();
  });

  it("deploy is idle again when the answer arrived after the page was left", async () => {
    let finish: (value: unknown) => void = () => {};
    answers = { "/api/projects/p1/deploy": new Promise((resolve) => { finish = resolve; }) };
    const page = await keptPage(createElement(DeployButton, { projectId: "p1", projectSlug: "shop" }));
    await page.click(page.byText("button", "Deploy"));
    await page.hide();
    finish({ deployment: { id: "d1" } });
    await page.settle();
    await page.show();
    expect(loading(page, "Deploy")).toBe(false);
    await page.unmount();
  });

  it("stays busy on return while the request is still running, so it cannot be sent twice", async () => {
    const page = await keptPage(createElement(DeployButton, { projectId: "p1", projectSlug: "shop" }));
    await page.click(page.byText("button", "Deploy"));
    await leaveAndReturn(page);
    expect(loading(page, "Starting…")).toBe(true);
    await page.unmount();
  });

  it("rollback is idle again after Back", async () => {
    answers = { "/api/deployments/d0/rollback": { deployment: { id: "d2" } } };
    const page = await keptPage(createElement(RollbackButton, { targetId: "d0", projectSlug: "shop" }));
    await page.click(page.find((n) => n.nodeName === "BUTTON", "rollback"));
    expect(pushed).toEqual(["/projects/shop/deployments/d2"]);
    await leaveAndReturn(page);
    expect(loading(page, "Instant rollback")).toBe(false);
    await page.unmount();
  });
});

const server = { id: "s1", host: "nest.example.org", nestUsername: "sam", status: "connected" };

describe("new project flows after success", () => {
  it("closes the template dialog, so Back shows the catalog", async () => {
    answers = {
      "/api/projects/conflicts": { conflicts: [] },
      "/api/projects": { project: { id: "p1", slug: "hello" } },
      "/api/projects/p1/deploy": { deployment: { id: "d1" } },
    };
    const template = {
      slug: "hello", name: "Hello", description: "A starter", runtime: "node", sourceName: "sam/hello",
      sourceUrl: "https://github.com/sam/hello", port: 3000, project: {} as never,
    };
    const page = await keptPage(createElement(TemplatesView, { templates: [template], servers: [server], projects: [] }));
    await page.click(page.find((n) => n.nodeName === "BUTTON" && n.textContent.startsWith("Use template"), "use template"));
    await page.submit(page.find((n) => n.nodeName === "FORM", "the form"));
    await page.settle();
    expect(pushed).toEqual(["/projects/hello/deployments/d1"]);

    await leaveAndReturn(page);
    expect(page.elements().some((n) => n.getAttribute("id") === "dialog")).toBe(false);
    await page.unmount();
  });

  it("starts the image form again, instead of offering to redeploy the last app", async () => {
    answers = {
      "/api/servers/s1/capabilities": { deploymentModes: { image: true }, docker: { reason: null }, runtimes: [] },
      "/api/registries": { logins: [] },
      "/api/projects": { project: { id: "p1", slug: "nginx" } },
      "/api/projects/p1/deploy": { deployment: { id: "d1" } },
    };
    const page = await keptPage(
      createElement(NewProjectFlow, { servers: [server], github: { configured: false, installUrl: null, installations: [], notice: null }, startWithImage: true }),
    );
    await page.settle();
    await page.type(page.byId("img-ref"), "nginx:1.27");
    await page.submit(page.find((n) => n.nodeName === "FORM", "the form"));
    await page.settle();
    expect(pushed).toEqual(["/projects/nginx/deployments/d1"]);

    await leaveAndReturn(page);
    await page.settle();
    expect(page.props(page.byId("img-ref")).value).toBe("");
    expect(page.text()).toContain("Create and deploy");
    await page.unmount();
  });

  it("tells the flow when a repository project is made, in every way out of the form", async () => {
    answers = {
      "/api/projects": { project: { id: "p1", slug: "shop" } },
      "/api/projects/p1/deploy": { deployment: { id: "d1" } },
    };
    const onDone = vi.fn();
    const source = {
      repoUrl: "https://example.org/sam/shop.git", repoFullName: "sam/shop", installationId: null, branch: "main",
      sourceProvider: "generic" as const, providerConnectionId: null,
    };
    const page = await keptPage(createElement(Configure, { source, servers: [server], onBack: () => {}, onDone }));
    await page.click(page.byText("button", "Deploy"));
    await page.settle();
    expect(onDone).toHaveBeenCalledOnce();
    expect(pushed).toEqual(["/projects/shop/deployments/d1"]);
    await page.unmount();
  });

  it("image form keeps what it made when the deploy failed", async () => {
    let fail: (value: Error) => void = () => {};
    answers = {
      "/api/servers/s1/capabilities": { deploymentModes: { image: true }, docker: { reason: null }, runtimes: [] },
      "/api/registries": { logins: [] },
      "/api/projects": { project: { id: "p1", slug: "nginx" } },
      "/api/projects/p1/deploy": new Promise((_, reject) => { fail = reject; }),
    };
    const onDone = vi.fn();
    const page = await keptPage(createElement(NewImageApp, { servers: [server], onBack: () => {}, onDone }));
    await page.settle();
    await page.type(page.byId("img-ref"), "nginx:1.27");
    await page.submit(page.find((n) => n.nodeName === "FORM", "the form"));
    fail(new Error("Server unreachable."));
    await page.settle();
    await leaveAndReturn(page);

    expect(onDone).not.toHaveBeenCalled();
    expect(page.text()).toContain("The app was created, but the deploy did not start");
    await page.unmount();
  });
});
