import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CustomThemesSection } from "@/components/custom-themes";
import { CUSTOM_THEME_LIMIT, QUICK_DEFAULTS, deriveTokens, type CustomThemeView } from "@/lib/custom-theme";

const theme = (n: number, scheme: "light" | "dark" = "dark"): CustomThemeView => ({
  id: `abcdef0123456${String(n).padStart(3, "0")}`,
  preset: `custom:abcdef0123456${String(n).padStart(3, "0")}`,
  name: `Theme ${n}`,
  scheme,
  tokens: deriveTokens(QUICK_DEFAULTS[scheme], scheme),
  createdAt: 0,
  updatedAt: 0,
});

const render = (themes: CustomThemeView[]) =>
  renderToStaticMarkup(createElement(CustomThemesSection, { themes, onSaved: () => {}, onDeleted: () => {} }));

describe("the Your themes section", () => {
  it("turns New theme and Import off at the limit, and says why", () => {
    const html = render(Array.from({ length: CUSTOM_THEME_LIMIT }, (_, i) => theme(i)));
    expect(html).toContain(`${CUSTOM_THEME_LIMIT} of ${CUSTOM_THEME_LIMIT} used`);
    expect(html).toContain("Delete one to add another");
    expect(html.match(/ disabled=""/g)?.length).toBe(3);
  });

  it("draws only valid colours into the page", () => {
    const bad = theme(1);
    bad.tokens = { ...bad.tokens, primary: "url(https://example.com/x.png)" };
    const html = render([bad]);
    expect(html).not.toContain("url(");
  });
});
