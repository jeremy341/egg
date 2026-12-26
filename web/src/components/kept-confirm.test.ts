import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

/** The dialog primitives need a real browser. Only the confirm logic around them is under test. */
vi.mock("@base-ui/react/alert-dialog", () => {
  const Root = ({ open, onOpenChange, children }: { open: boolean; onOpenChange: (next: boolean) => void; children: ReactNode }) =>
    createElement("div", { "data-open": String(open) }, createElement("button", { type: "button", onClick: () => onOpenChange(true) }, "open"), children);
  const Pass = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  const None = () => null;
  return { AlertDialog: { Root, Trigger: None, Portal: Pass, Backdrop: None, Popup: Pass, Title: Pass, Description: Pass, Close: Pass } };
});
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, loading, onClick, type = "button" }: { children?: ReactNode; loading?: boolean; onClick?: () => void; type?: string }) =>
    createElement("button", { type, onClick, "data-loading": String(Boolean(loading)) }, children),
}));

import { TypedConfirmDialog } from "@/components/container-typed-confirm";
import { keptPage } from "@/components/test/kept-page";
import { ConfirmDialog } from "@/components/ui/alert-dialog";

const isOpen = (page: Awaited<ReturnType<typeof keptPage>>) =>
  page.find((node) => node.hasAttribute("data-open"), "the dialog").getAttribute("data-open") === "true";

describe("a confirm dialog on a kept page", () => {
  it("closes and stops loading when the action finishes after Back", async () => {
    let finish = () => {};
    const onConfirm = () => new Promise<void>((resolve) => { finish = resolve; });
    const page = await keptPage(
      createElement(ConfirmDialog, { trigger: createElement("button"), title: "Restore?", confirmLabel: "Restore", pendingLabel: "Restoring…", onConfirm }),
    );
    // The page has been left and shown again once, as after any earlier visit.
    await page.hide();
    await page.show();
    await page.click(page.byText("button", "open"));
    await page.click(page.byText("button", "Restore"));
    expect(page.byText("button", "Restoring…").getAttribute("data-loading")).toBe("true");

    await page.hide();
    finish();
    await page.settle();
    await page.show();

    expect(isOpen(page)).toBe(false);
    expect(page.byText("button", "Restore").getAttribute("data-loading")).toBe("false");
    await page.unmount();
  });

  it("shows the error when a typed confirm fails while the page is hidden", async () => {
    let fail: (value: Error) => void = () => {};
    const onConfirm = () => new Promise<void>((_, reject) => { fail = reject; });
    const page = await keptPage(
      createElement(TypedConfirmDialog, { trigger: createElement("button"), title: "Delete?", expected: "shop", confirmLabel: "Delete", pendingLabel: "Deleting…", onConfirm }),
    );
    await page.click(page.byText("button", "open"));
    await page.type(page.find((node) => node.nodeName === "INPUT", "the name field"), "shop");
    await page.submit(page.find((node) => node.nodeName === "FORM", "the form"));

    await page.hide();
    fail(new Error("The volume is in use."));
    await page.settle();
    await page.show();

    expect(page.text()).toContain("The volume is in use.");
    expect(page.byText("button", "Delete").getAttribute("data-loading")).toBe("false");
    await page.unmount();
  });
});
