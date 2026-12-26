import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

/** What the saved plan says when it is read. */
let state = "executing";
let reads = 0;

vi.mock("@/components/api", () => ({
  api: async (url: string, init: { body?: { confirm?: boolean; unit?: string } } = {}) => {
    if (url.endsWith("/confirm")) throw new Error("The connection was lost.");
    if (url.includes("/adoption/")) {
      reads += 1;
      return { plan: { state, expiresAt: "2999-01-01T00:00:00.000Z" } };
    }
    if (init.body) return { plan: { id: "plan1", unit: "blog.service", workDir: "/home/me/blog", commit: "abcdef123", port: 3000, expiresAt: "2999-01-01T00:00:00.000Z" } };
    return { app: { portInUse: true, services: [{ unit: "blog.service", folder: "blog", running: true }] } };
  },
  apiErrorCode: () => undefined,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }) }));
vi.mock("next/link", () => ({ default: ({ children, ...rest }: { children?: ReactNode }) => createElement("a", rest, children) }));
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, loading, ...rest }: { children?: ReactNode; loading?: boolean; render?: unknown }) =>
    createElement("button", { ...rest, render: undefined, "data-loading": String(Boolean(loading)) } as object, children),
  buttonVariants: () => "",
}));
vi.mock("@/components/ui/alert-dialog", () => ({
  ConfirmDialog: ({ confirmLabel, onConfirm }: { confirmLabel: string; onConfirm: () => void }) =>
    createElement("button", { type: "button", onClick: onConfirm }, confirmLabel),
}));

import { ImportApp } from "@/components/import-app";
import { keptPage } from "@/components/test/kept-page";

afterEach(() => vi.useRealTimers());

describe("waiting for a switch whose answer was lost", () => {
  it("goes on reading the result after the page was left and shown again", async () => {
    const page = await keptPage(
      createElement(ImportApp, {
        serverId: "s1",
        serverLabel: "me.hackclub.app",
        projects: [],
        project: { id: "p1", slug: "blog", name: "Blog", repo: "me/blog", port: 3000, productionBranch: "main", blocked: null },
        previews: [{ id: "d1", branch: "egg-import", sha: "abcdef123", port: 3001, state: "ready" }] as never,
        executing: false,
        signInFresh: true,
      }),
    );
    await page.click(page.byText("button", "Find my app"));
    await page.click(page.byText("button", "Check if it is ready"));
    await page.tick(page.find((n, p) => n.nodeName === "INPUT" && p.type === "checkbox", "the acknowledgement"), true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await page.click(page.byText("button", "Stop it and switch"));
    await page.settle();
    expect(page.text()).toContain("Waiting for the result");

    // The next read falls due while the page is hidden.
    await page.hide();
    await vi.advanceTimersByTimeAsync(60_000);
    const readWhileShown = reads;
    state = "completed";
    await page.show();
    await page.settle();

    expect(reads).toBe(readWhileShown + 1);
    expect(page.text()).toContain("Blog now runs in Egg");
    await page.unmount();
  });
});
