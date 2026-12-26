import { createElement, type ReactElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls: { url: string; method?: string }[] = [];
let failDelete = false;

vi.mock("@/components/api", () => ({
  api: async (url: string, init: { method?: string } = {}) => {
    calls.push({ url, ...init });
    if (failDelete && init.method === "DELETE") throw new Error("Server said no.");
    return { deployment: { id: "d2" }, rules: [{ id: "r1", metricLabel: "Memory (MB)", metric: "memory_mb", comparison: "above", threshold: 500, durationMinutes: 5, paused: false, statusLabel: "OK", status: "ok", lastValue: null }] };
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }) }));
vi.mock("next/link", () => ({ default: ({ children, ...rest }: { children?: ReactNode }) => createElement("a", rest, children) }));
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, loading, ...rest }: { children?: ReactNode; loading?: boolean; render?: unknown }) =>
    createElement("button", { ...rest, render: undefined, "data-loading": String(Boolean(loading)) } as object, children),
  buttonVariants: () => "",
}));
/** Stands in for the dialog: the trigger is not the action, the button inside is. */
vi.mock("@/components/ui/alert-dialog", () => ({
  ConfirmDialog: (props: { trigger: ReactElement; title: string; description: string; onConfirm: () => Promise<void> }) =>
    createElement(
      "div",
      null,
      props.trigger,
      createElement("p", null, props.title, " ", props.description),
      createElement("button", { type: "button", "data-confirm": "yes", onClick: () => props.onConfirm() }, "confirm"),
    ),
}));

import { AlertRulesCard } from "@/components/alert-rules-card";
import { AnalyticsSetup } from "@/components/analytics-setup";
import { NotificationsCard, StatusPageCard } from "@/components/project-automation";
import { RollbackButton } from "@/components/rollback-button";
import { keptPage } from "@/components/test/kept-page";
import type { ProjectView } from "@/server/queries";

afterEach(() => {
  calls.length = 0;
  failDelete = false;
});

const project = { id: "p1", workloadKind: "web", statusUrl: "https://egg.test/status/abc", notify: { kind: "discord", on: "all" } } as unknown as ProjectView;
const deletes = () => calls.filter((c) => c.method === "DELETE").map((c) => c.url);

const cases = [
  { name: "unpublish status page", card: createElement(StatusPageCard, { project }), trigger: "Unpublish", url: "/api/projects/p1/status-page", warns: "new URL" },
  { name: "turn off analytics", card: createElement(AnalyticsSetup, { projectId: "p1", initialSnippet: "<script></script>" }), trigger: "Turn off", url: "/api/projects/p1/analytics", warns: "new key" },
  { name: "remove the notification webhook", card: createElement(NotificationsCard, { project }), trigger: "Remove", url: "/api/projects/p1/notify", warns: "paste it again" },
  { name: "delete an alert rule", card: createElement(AlertRulesCard, { project }), trigger: "Delete rule: Memory (MB) above 500", url: "/api/projects/p1/alert-rules/r1", warns: "add it again" },
];

describe.each(cases)("$name", ({ card, trigger, url, warns }) => {
  it("asks first, says what is lost, and deletes only when confirmed", async () => {
    const page = await keptPage(card);
    await page.settle();
    expect(page.text()).toContain(warns);
    const button = page.byText("button", trigger);
    expect(page.props(button).onClick).toBeUndefined();
    expect(deletes()).toEqual([]);
    await page.click(page.find((n) => n.getAttribute("data-confirm") === "yes", "confirm"));
    expect(deletes()).toEqual([url]);
    await page.unmount();
  });

  it("lets a failure reach the dialog instead of swallowing it", async () => {
    failDelete = true;
    const page = await keptPage(card);
    await page.settle();
    const confirm = page.find((n) => n.getAttribute("data-confirm") === "yes", "confirm");
    await expect((page.props(confirm).onClick as () => Promise<void>)()).rejects.toThrow("Server said no.");
    await page.unmount();
  });
});

describe("rollback", () => {
  it("asks first, names the release, and rolls back only when confirmed", async () => {
    const page = await keptPage(createElement(RollbackButton, { targetId: "d0", targetLabel: "Fix the header", projectSlug: "shop" }));
    expect(page.text()).toContain("Fix the header");
    expect(page.props(page.find((n) => n.nodeName === "BUTTON" && n.textContent.includes("Instant rollback"), "the trigger")).onClick).toBeUndefined();
    expect(calls).toEqual([]);
    await page.click(page.find((n) => n.getAttribute("data-confirm") === "yes", "confirm"));
    expect(calls.map((c) => c.url)).toEqual(["/api/deployments/d0/rollback"]);
    await page.unmount();
  });
});
