import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { UTM_ALLOWLIST_MAX, UTM_ALLOWLIST_VALUE } from "@/server/analytics-fields";
import {
  AnalyticsFeatures,
  RECORDS,
  addAllowedValue,
  type Features,
} from "./analytics-features";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));

const off: Features = {
  clicks: false,
  time: false,
  funnel: false,
  steps: [],
  referrers: false,
  campaigns: false,
  utmAllowlist: { source: [], medium: [], campaign: [] },
  retentionDays: 90,
  vitals: false,
  events: false,
  live: false,
  retention: false,
  locations: false,
};

const render = (features: Partial<Features> = {}) =>
  renderToStaticMarkup(createElement(AnalyticsFeatures, { projectId: "p1", initial: { ...off, ...features } }));
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ");
/** The opening tag of the element with this id. */
const tag = (html: string, id: string) => html.match(new RegExp(`<[a-z]+[^>]*\\bid="${id}"[^>]*>`))?.[0] ?? "";

describe("the analytics switches on the Setup tab", () => {
  it("starts with Referrers and Campaigns off, and shows each as on when it is", () => {
    const html = render();
    expect(tag(html, "analytics-referrers")).not.toContain("checked");
    expect(tag(html, "analytics-campaigns")).not.toContain("checked");
    const on = render({ referrers: true, campaigns: true, utmAllowlist: { source: ["x"], medium: [], campaign: [] } });
    expect(tag(on, "analytics-referrers")).toContain("checked");
    expect(tag(on, "analytics-campaigns")).toContain("checked");
    // One does not follow the other.
    const referrersOnly = render({ referrers: true });
    expect(tag(referrersOnly, "analytics-referrers")).toContain("checked");
    expect(tag(referrersOnly, "analytics-campaigns")).not.toContain("checked");
  });

  it("says each of these switches deletes what it stored when it is turned off", () => {
    expect(RECORDS.referrers).toContain("Turning it off deletes the referrers already stored.");
    expect(RECORDS.campaigns).toContain("Turning it off deletes the campaign values already stored.");
    expect(RECORDS.locations).toContain("Turning it off deletes the countries already stored.");
    expect(RECORDS.retention).toContain("Turning it off deletes the codes already stored.");
    const t = text(render());
    expect(t).toContain(RECORDS.referrers);
    expect(t).toContain(RECORDS.campaigns);
  });

  it("says only listed campaign values are recorded and anything else is dropped", () => {
    const t = text(render());
    expect(t).toContain("Only the values listed here are recorded; anything else in the address is dropped.");
    expect(RECORDS.campaigns).toContain("only the values you list below, matched exactly");
    expect(RECORDS.campaigns).toContain("Any other value is dropped and never stored.");
  });
});

describe("the campaign allowlist editor", () => {
  it("cannot turn Campaigns on until one value is saved, and says so", () => {
    const empty = render();
    expect(tag(empty, "analytics-campaigns")).toContain("disabled");
    expect(text(empty)).toContain("Save at least one value to be able to turn Campaigns on.");
    const withValue = render({ utmAllowlist: { source: ["newsletter"], medium: [], campaign: [] } });
    expect(tag(withValue, "analytics-campaigns")).not.toContain("disabled");
    expect(text(withValue)).not.toContain("Save at least one value");
  });

  it("leaves Save disabled until a value changes", () => {
    const html = render({ utmAllowlist: { source: ["x"], medium: [], campaign: [] } });
    expect(html).toMatch(/<button[^>]*disabled[^>]*>\s*Save allowed values/);
  });
});

describe("adding an allowlist value", () => {
  it("trims it and adds it at the end", () => {
    expect(addAllowedValue(["a"], "  spring-26 ")).toEqual({ list: ["a", "spring-26"] });
  });

  it("follows the rule the server uses, for every value it allows and refuses", () => {
    for (const ok of ["a", "Newsletter", "spring-26", "utm.source_1", "a".repeat(40)]) {
      expect(UTM_ALLOWLIST_VALUE.test(ok)).toBe(true);
      expect(addAllowedValue([], ok)).toEqual({ list: [ok] });
    }
    for (const bad of ["", "   ", "-x", "has space", "a/b", "é", "a".repeat(41), "x?y=1", "a@b.com"]) {
      expect(addAllowedValue([], bad), bad).toHaveProperty("error");
    }
  });

  it("refuses a value that is already listed, matching exactly, capitals included", () => {
    expect(addAllowedValue(["email"], "email")).toEqual({ error: "email is already on the list." });
    expect(addAllowedValue(["email"], "Email")).toEqual({ list: ["email", "Email"] });
  });

  it("refuses a twenty-first value", () => {
    const full = Array.from({ length: UTM_ALLOWLIST_MAX }, (_, i) => `v${i}`);
    expect(addAllowedValue(full, "one-more")).toEqual({ error: "A list holds at most 20 values." });
    expect(addAllowedValue(full.slice(1), "one-more")).toHaveProperty("list");
  });
});
