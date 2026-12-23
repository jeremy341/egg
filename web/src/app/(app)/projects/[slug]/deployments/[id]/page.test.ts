import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "@/server/http";
import DeploymentPage from "./page";

const mocks = vi.hoisted(() => ({
  deploymentView: vi.fn(),
  requireUser: vi.fn(),
}));

vi.mock("@/server/auth/current", () => ({ requireUser: mocks.requireUser }));
vi.mock("@/server/queries", () => ({ deploymentView: mocks.deploymentView }));

type ContentProps = { params: Promise<{ slug: string; id: string }> };

async function invokePageContent() {
  const pageElement = DeploymentPage({
    params: Promise.resolve({ slug: "demo", id: "deployment-1" }),
  });
  const contentElement = pageElement.props.children as ReactElement<ContentProps>;
  const contentComponent = contentElement.type as (props: ContentProps) => Promise<ReactNode>;
  return contentComponent(contentElement.props);
}

describe("the deployment page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "user-1" });
  });

  it("lets unexpected load errors reach the route error boundary", async () => {
    const databaseError = new Error("Database unavailable");
    mocks.deploymentView.mockRejectedValue(databaseError);

    await expect(invokePageContent()).rejects.toBe(databaseError);
  });

  it("keeps missing deployments on the not-found path", async () => {
    mocks.deploymentView.mockRejectedValue(new HttpError(404, "Deployment not found"));

    await expect(invokePageContent()).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
  });
});
