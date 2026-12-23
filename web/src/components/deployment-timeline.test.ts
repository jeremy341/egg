import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DeploymentTimeline } from "@/components/deployment-timeline";
import { buildTimeline, type TimelineDeployment } from "@/lib/deploy-timeline";

const T0 = Date.parse("2026-11-13T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000);
const base: TimelineDeployment = {
  state: "queued", source: "manual", env: "production", port: 5173, error: null,
  createdAt: at(0), startedAt: null, activationStartedAt: null, finishedAt: null,
};
const render = (dep: TimelineDeployment) =>
  renderToStaticMarkup(createElement(DeploymentTimeline, { timeline: buildTimeline(dep, [], []), repo: "sam/recipe-api", sha: "837638e1234567" }));

describe("DeploymentTimeline", () => {
  it("is an ordered list with the current step marked and a polite live region", () => {
    const html = render({ ...base, state: "building", startedAt: at(1) });
    expect(html).toContain("<ol");
    expect(html).toContain('aria-current="step"');
    expect(html).toContain('role="status" aria-live="polite"');
  });

  it("shows no alert for a deployment that went well", () => {
    const html = render({ ...base, state: "ready", startedAt: at(1), finishedAt: at(70) });
    expect(html).not.toContain('data-tour="error-summary"');
    expect(html).toContain('data-status="done"');
  });

});
