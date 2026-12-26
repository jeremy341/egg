import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }) }));
vi.mock("next/link", () => ({ default: ({ children, ...rest }: { children?: ReactNode }) => createElement("a", rest, children) }));
vi.mock("@/components/account-context", () => ({ useAccount: () => ({ user: { shownName: "Sam Rivera", avatar: "hen", isAdmin: false }, servers: [], projects: [] }) }));

import { DocsLink } from "@/components/settings-ui";
import { UserMenu } from "@/components/user-menu";

const nameOf = (html: string) => html.match(/aria-label="([^"]*)"/)?.[1] ?? "";

describe("accessible names contain the visible text", () => {
  it("on the account menu button", () => {
    expect(nameOf(renderToStaticMarkup(createElement(UserMenu)))).toBe("Sam Rivera, account menu");
  });

  it("on the docs links, whatever they are labelled", () => {
    const link = (label?: string) => nameOf(renderToStaticMarkup(createElement(DocsLink, { href: "/docs/env", topic: "environment variables", label })));
    expect(link("Learn more")).toBe("Learn more about environment variables");
    expect(link()).toContain("docs");
  });
});
