import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const saved: string[] = [];
const stored = "one\r\ntwo\r\n";

vi.mock("@/components/file-manager-api", () => ({
  FileApiError: class extends Error {},
  fileGet: async (_base: string, op: string) =>
    op === "list"
      ? { entries: [{ name: "a.ini", type: "file", size: stored.length, modified: null }], scope: { writable: true, liveRelease: false }, truncated: false }
      : { content: stored, binary: false, truncated: false },
  filePost: async () => ({}),
  fileSaveText: async (_base: string, _path: string, content: string) => { saved.push(content); },
  fileUpload: async () => ({}),
}));
vi.mock("next/link", () => ({ default: ({ children, ...rest }: { children?: ReactNode }) => createElement("a", rest, children) }));
vi.mock("@/components/file-manager-dialogs", () => ({ ActionDialog: () => null }));
vi.mock("@/components/file-manager-upload", () => ({ UploadPanel: () => null }));
vi.mock("@/components/ui/alert-dialog", () => {
  const None = () => null;
  return { AlertDialog: None, AlertDialogClose: None, AlertDialogContent: None, AlertDialogDescription: None, AlertDialogFooter: None, AlertDialogTitle: None, AlertDialogTrigger: None, ConfirmDialog: None };
});
vi.mock("@/components/ui/button", () => ({ Button: () => null, buttonVariants: () => "" }));
vi.mock("@/components/file-manager-table", () => ({
  FileTable: ({ entries, onOpen }: { entries: unknown[]; onOpen: (entry: unknown) => void }) =>
    createElement("button", { type: "button", onClick: () => onOpen(entries[0]) }, "open file"),
}));
/** Stands in for the editor. A real textarea hands back LF endings, so the test types only those. */
vi.mock("@/components/file-manager-preview", () => ({
  FilePreview: ({ edit, onEdit, onDraft, onSave }: { edit: { draft: string } | null; onEdit: () => void; onDraft: (text: string) => void; onSave: () => void }) =>
    createElement(
      "div",
      null,
      createElement("button", { type: "button", onClick: onEdit }, "edit"),
      createElement("textarea", { id: "editor", value: edit?.draft ?? "", onChange: (e: { target: { value: string } }) => onDraft(e.target.value) }),
      createElement("button", { type: "button", onClick: onSave }, "save"),
    ),
}));

import { FileManager } from "@/components/file-manager";
import { keptPage } from "@/components/test/kept-page";

describe("saving a file that uses CRLF", () => {
  it("writes CRLF back after an edit", async () => {
    const page = await keptPage(createElement(FileManager, { projectId: "p1", slug: "shop", projectName: "Shop", initialPath: "shared", fileWrites: true }));
    await page.settle();
    await page.click(page.byText("button", "open file"));
    await page.settle();
    await page.click(page.byText("button", "edit"));
    expect(page.props(page.byId("editor")).value).toBe("one\ntwo\n");
    await page.type(page.byId("editor"), "one\ntwo\nthree\n");
    await page.click(page.byText("button", "save"));
    await page.settle();
    expect(saved).toEqual(["one\r\ntwo\r\nthree\r\n"]);
    await page.unmount();
  });
});
