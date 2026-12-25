import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { APP_STOPPED_HINT } from "@/lib/app-stopped";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }) }));

const { DeployButton } = await import("@/components/deploy-button");
const { RollbackButton } = await import("@/components/rollback-button");
const { RepositoryDriftCard } = await import("@/components/repository-drift-card");
const { DeploymentLifecycleCard } = await import("@/components/deployment-lifecycle-card");

/** The attribute, not the `disabled:` styling classes every button carries. */
const IS_DISABLED = /\sdisabled(=|\s|>)/;
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe("the deploy controls of a stopped app", () => {
  it("switches Deploy off and says why", () => {
    const off = html(createElement(DeployButton, { projectId: "p", projectSlug: "s", disabledReason: APP_STOPPED_HINT }));
    expect(off).toMatch(IS_DISABLED);
    expect(off).toContain(APP_STOPPED_HINT);
    expect(html(createElement(DeployButton, { projectId: "p", projectSlug: "s" }))).not.toMatch(IS_DISABLED);
  });

  it("switches Instant rollback off and says why, even when there is a release to go back to", () => {
    const off = html(createElement(RollbackButton, { targetId: "t", projectSlug: "s", disabledReason: APP_STOPPED_HINT }));
    expect(off).toMatch(IS_DISABLED);
    expect(off).toContain(APP_STOPPED_HINT);
    expect(html(createElement(RollbackButton, { targetId: "t", projectSlug: "s" }))).not.toMatch(IS_DISABLED);
  });

  it("turns Restart off in the live controls", () => {
    const off = html(createElement(DeploymentLifecycleCard, { deploymentId: "d", appStopped: true }));
    expect(off).toContain(APP_STOPPED_HINT);
    expect(html(createElement(DeploymentLifecycleCard, { deploymentId: "d" }))).not.toContain(APP_STOPPED_HINT);
  });

  it("renders the missed-push card with the flag", () => {
    expect(() => html(createElement(RepositoryDriftCard, { projectId: "p", slug: "s", appStopped: true }))).not.toThrow();
  });
});
