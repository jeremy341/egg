import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectView } from "@/server/queries";
import type { Preferences } from "@/lib/preferences";

const calls: { url: string; method?: string; body?: unknown }[] = [];
/** Answers by URL. Anything not listed never answers, so a card just stays loading. */
let answers: Record<string, unknown> = {};

vi.mock("@/components/api", () => ({
  api: (url: string, init: { method?: string; body?: unknown } = {}) => {
    calls.push({ url, ...init });
    const key = `${init.method ?? (init.body ? "POST" : "GET")} ${url}`;
    return key in answers ? Promise.resolve(answers[key]) : new Promise(() => {});
  },
  apiErrorCode: () => undefined,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));
vi.mock("next/link", () => ({ default: ({ children, ...rest }: { children?: ReactNode }) => createElement("a", rest, children) }));
vi.mock("next-themes", () => ({ useTheme: () => ({ setTheme: () => {} }) }));
// Not under test, and it draws a dialog of its own. The members card is left alone too.
vi.mock("@/components/move-project", () => ({ MoveProjectCard: () => null }));
vi.mock("@/components/settings-nav", () => ({ SettingsNav: () => null }));
vi.mock("@/components/motion/swap", () => ({ Swap: ({ children }: { children?: ReactNode }) => createElement("span", null, children) }));
vi.mock("@/components/ui/alert-dialog", () => ({ ConfirmDialog: () => null }));
vi.mock("@/components/custom-themes", () => ({ CustomThemesSection: () => null }));
vi.mock("@/components/display-settings", () => ({ DisplaySettings: () => null }));
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, loading, ...rest }: { children?: ReactNode; loading?: boolean; render?: unknown; variant?: string }) =>
    createElement("button", { ...rest, render: undefined, "data-loading": String(Boolean(loading)) } as object, children),
  buttonVariants: () => "",
}));
vi.mock("@/components/segmented", () => ({ Segmented: () => null }));

import { AdminDashboard } from "@/components/admin-dashboard";
import { AppPowerCard } from "@/components/app-power-card";
import { HomepageFeedCard } from "@/components/homepage-feed-card";
import { ImageSourceCard } from "@/components/image-source-card";
import { NotificationsCard, StatusPageCard } from "@/components/project-automation";
import { ProjectSettings } from "@/components/project-settings";
import { SettingsForm } from "@/components/settings-form";
import { keptPage } from "@/components/test/kept-page";
import { DEFAULT_PREFERENCES } from "@/lib/preferences";

afterEach(() => {
  calls.length = 0;
  answers = {};
});

const project = (over: Partial<ProjectView> = {}) =>
  ({
    id: "p1", slug: "shop", name: "Shop", repo: "sam/shop", repoUrl: "https://github.com/sam/shop", branch: "main", runtime: "node",
    workloadKind: "web", deploymentMode: "native", listenPort: 3000, healthPath: "/", healthTimeoutSeconds: 3, healthIntervalSeconds: null,
    healthDeployIntervalSeconds: 1, healthDeployWaitSeconds: 45, stoppedAt: null, startCommand: null, autoDeploy: true, privateSubmodules: false,
    domains: [], serverId: "s1", serverHost: "nest.example.org", nestUsername: "sam", dockerfilePath: null, composeFilePath: null,
    composeService: null, containerPort: null, deletionProtected: false, hookActive: false, notify: null, statusUrl: null,
    homepageFeed: false, homepageFeedPossible: true, ...over,
  }) as unknown as ProjectView;

const current = { runtime: "node", installCommand: "npm ci", buildCommand: null, startCommand: null, outputDir: null, rootDir: ".", healthPath: "/" };

describe("project settings on a kept page", () => {
  const settings = (p: ProjectView) => createElement(ProjectSettings, { project: p, env: [] });
  const patches = () => calls.filter((c) => c.method === "PATCH").map((c) => c.body);

  async function open() {
    answers = { "GET /api/projects/p1/clone": { current, sources: [] }, "PATCH /api/projects/p1": {} };
    const page = await keptPage(settings(project()));
    await page.settle();
    return page;
  }

  it("saves only the field that was changed", async () => {
    const page = await open();
    await page.type(page.byId("ps-port"), "4000");
    await page.submit(page.byId("run-form"));
    expect(patches()).toEqual([{ listenPort: 4000 }]);

    // A second save does not send it again.
    await page.submit(page.byId("run-form"));
    expect(patches()).toHaveLength(1);
    expect(page.text()).toContain("Nothing had changed");
    await page.unmount();
  });

  it("takes newer values from the server and keeps what was typed", async () => {
    const page = await open();
    await page.type(page.byId("ps-port"), "4000");
    await page.hide();
    await page.rerender(settings(project({ branch: "release", listenPort: 3000, autoDeploy: false })));
    await page.show();
    await page.settle();

    expect(page.props(page.byId("ps-branch")).value).toBe("release");
    expect(page.props(page.byId("ps-port")).value).toBe("4000");
    await page.submit(page.byId("run-form"));
    expect(patches()).toEqual([{ listenPort: 4000 }]);
    await page.unmount();
  });

  it("keeps a typed build setting when the saved ones are read again on return", async () => {
    const page = await open();
    await page.type(page.byId("ps-build"), "npm run build");
    await page.hide();
    answers["GET /api/projects/p1/clone"] = { current: { ...current, installCommand: "pnpm install" }, sources: [] };
    await page.show();
    await page.settle();

    expect(page.props(page.byId("ps-install")).value).toBe("pnpm install");
    await page.submit(page.byId("run-form"));
    expect(patches()).toEqual([{ buildCommand: "npm run build" }]);
    await page.unmount();
  });

  it("sends the mode together with the fields that belong to it", async () => {
    const page = await open();
    await page.hide();
    await page.rerender(settings(project({ deploymentMode: "dockerfile", dockerfilePath: "Dockerfile", containerPort: 80 })));
    await page.show();
    await page.type(page.byId("ps-container-port"), "8080");
    await page.submit(page.byId("run-form"));
    expect(patches()).toEqual([{ deploymentMode: "dockerfile", dockerfilePath: "Dockerfile", containerPort: 8080 }]);
    await page.unmount();
  });
});

describe("other settings cards on a kept page", () => {
  it("follow the server when something else changed it", async () => {
    const cards = (p: ProjectView) =>
      createElement(
        "div",
        null,
        createElement(StatusPageCard, { project: p }),
        createElement(HomepageFeedCard, { project: p }),
        createElement(AppPowerCard, { project: p, deploymentId: "d1" }),
      );
    const page = await keptPage(cards(project()));
    await page.hide();
    await page.rerender(cards(project({ statusUrl: "https://egg.test/status/new", homepageFeed: true, stoppedAt: "2026-12-26T10:00:00.000Z" } as Partial<ProjectView>)));
    await page.show();

    expect(page.text()).toContain("Shown on the Egg homepage.");
    expect(page.text()).toContain("This app is stopped");
    expect(page.text()).not.toContain("Not published.");
    await page.unmount();
  });

  it("replaces a webhook URL without resetting a newer Send choice", async () => {
    answers = { "PUT /api/projects/p1/notify": { notify: { kind: "discord", on: "failures" } } };
    const card = (on: "all" | "failures") => createElement(NotificationsCard, { project: project({ notify: { kind: "discord", on } }) });
    const page = await keptPage(card("all"));
    await page.hide();
    await page.rerender(card("failures"));
    await page.show();
    await page.type(page.byId("notify-url"), "https://discord.com/api/webhooks/1/x");
    await page.submit(page.find((node) => node.nodeName === "FORM", "the form"));

    expect(calls.at(-1)?.body).toEqual({ url: "https://discord.com/api/webhooks/1/x" });
    await page.unmount();
  });

  it("sends only the changed part of an image app's source", async () => {
    answers = { "GET /api/registries": { logins: [] }, "POST /api/projects/p1/image": {} };
    const card = (imageRef: string) =>
      createElement(ImageSourceCard, { project: { id: "p1", imageRef, pullPolicy: "auto", registryCredentialId: null } });
    const page = await keptPage(card("nginx:1.27"));
    await page.type(page.byId("is-pull"), "always");
    await page.hide();
    await page.rerender(card("nginx:1.28"));
    await page.show();

    expect(page.props(page.byId("is-image")).value).toBe("nginx:1.28");
    await page.submit(page.byId("image-form"));
    expect(calls.at(-1)?.body).toEqual({ pullPolicy: "always" });
    await page.unmount();
  });
});

describe("account settings on a kept page", () => {
  const form = (initial: Preferences) => createElement(SettingsForm, { initial, hackClubName: "Sam" });
  const saves = () => calls.filter((c) => c.url === "/api/preferences").map((c) => c.body);

  it("does not put an old name or branch back when the field loses focus", async () => {
    const page = await keptPage(form({ ...DEFAULT_PREFERENCES, displayName: "Old", defaultBranch: "main" }));
    await page.hide();
    await page.rerender(form({ ...DEFAULT_PREFERENCES, displayName: "New", defaultBranch: "trunk" }));
    await page.show();

    for (const name of ["displayName", "defaultBranch"]) {
      const input = page.find((node, props) => node.nodeName === "INPUT" && props.name === name, name);
      await (page.props(input).onBlur as () => unknown)();
    }
    expect(saves()).toEqual([]);
    await page.unmount();
  });

  it("names only the analytics switch that was touched", async () => {
    const page = await keptPage(form({ ...DEFAULT_PREFERENCES, analyticsDefaults: { clicks: true } }));
    const box = page.find((node, props) => node.nodeName === "INPUT" && props.name === "analytics-time", "the time switch");
    await page.tick(box, true);
    expect(saves()).toEqual([{ analyticsDefaults: { time: true } }]);
    await page.unmount();
  });
});

describe("the maintenance window on a kept page", () => {
  const off = { enabled: false, active: false, message: "", startsAt: null, endsAt: null, updatedAt: null };
  const overview = (maintenance: object) => ({ users: 1, projects: 1, servers: 1, maintenance, jobs: [], cleanup: [], reports: [], events: [] });

  it("keeps what was saved elsewhere since the page was loaded", async () => {
    const newer = { ...off, enabled: true, message: "Set from another tab", endsAt: "2030-01-01T00:00:00.000Z" };
    answers = { "GET /api/admin/overview": overview(newer), "PUT /api/admin/maintenance": { maintenance: newer } };
    const page = await keptPage(createElement(AdminDashboard, { initial: overview(off) as never }));
    await page.type(page.byId("maintenance-message"), "Back at noon");
    await page.submit(page.find((node) => node.nodeName === "FORM", "the form"));
    await page.settle();

    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({
      enabled: true,
      message: "Back at noon",
      startsAt: null,
      endsAt: "2030-01-01T00:00:00.000Z",
    });
    await page.unmount();
  });
});
