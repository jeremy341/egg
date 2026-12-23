import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setupChecklist } from "@/server/setup-checklist";
import { AdminSetupChecklist } from "@/components/admin-setup-checklist";

vi.mock("@/server/setup-checklist", () => ({ setupChecklist: vi.fn() }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => createElement("a", { href, ...rest }, children),
}));

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

beforeEach(() => {
  vi.mocked(setupChecklist).mockReset();
});

describe("set-up checklist card", () => {
  it("says each item's state in words, with a link to fix it", async () => {
    vi.mocked(setupChecklist).mockResolvedValue([
      { id: "a", title: "Sign-in method", done: true, optional: false, detail: "Sign-in works.", link: { href: "https://example.test/guide", label: "How sign-in works" } },
      { id: "b", title: "GitHub App", done: false, optional: true, detail: "Not set up.", link: { href: "/docs/selfhost", label: "GitHub App guide" } },
    ]);

    const html = renderToStaticMarkup(await AdminSetupChecklist({ userId: "admin" }));
    expect(setupChecklist).toHaveBeenCalledWith("admin");
    expect(text(html)).toContain("1 of 2 done.");
    expect(text(html)).toContain("Sign-in method Done Sign-in works.");
    expect(text(html)).toContain("GitHub App Not done · Optional Not set up.");
    expect(html).toContain('href="https://example.test/guide"');
    expect(html).toContain('href="/docs/selfhost"');
    expect(html.match(/<svg[^>]*aria-hidden="true"/g)).toHaveLength(2);
  });

  it("renders nothing when no check could run", async () => {
    vi.mocked(setupChecklist).mockResolvedValue([]);
    expect(await AdminSetupChecklist({ userId: "admin" })).toBeNull();
  });
});
