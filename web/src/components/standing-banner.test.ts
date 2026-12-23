import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { standingNotice, type AccountStanding } from "@/server/account-standing";
import { StandingBanner } from "@/components/standing-banner";

function markup(standing: AccountStanding): string | null {
  const notice = standingNotice(standing);
  return notice ? renderToStaticMarkup(createElement(StandingBanner, { notice })) : null;
}

describe("suspension banner", () => {
  it("shows nothing for an active account", () => {
    expect(markup({ state: "active" })).toBeNull();
  });

});
