import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { instanceStatus } from "@/server/instance-status";
import { AdminInstanceHealth } from "@/components/admin-instance-health";

vi.mock("@/server/instance-status", () => ({ instanceStatus: vi.fn() }));

beforeEach(() => {
  vi.mocked(instanceStatus).mockReset();
});

describe("admin instance health card", () => {
  it("shows only non-ok checks, with failures before warnings", async () => {
    vi.mocked(instanceStatus).mockResolvedValue([
      { id: "healthy", title: "Healthy check", status: "ok", detail: "All good." },
      { id: "worker", title: "Worker", status: "warn", detail: "No recent lease." },
      { id: "secret", title: "Application secret", status: "fail", detail: "Too short." },
    ]);

    const html = renderToStaticMarkup(await AdminInstanceHealth());
    expect(html).toContain("Application secret");
    expect(html).toContain("Worker");
    expect(html).not.toContain("Healthy check");
    expect(html.indexOf("Application secret")).toBeLessThan(html.indexOf("Worker"));
  });

  it("shows the all-clear state when there are no checks to surface", async () => {
    vi.mocked(instanceStatus).mockResolvedValue([
      { id: "healthy", title: "Healthy check", status: "ok", detail: "All good." },
    ]);

    const html = renderToStaticMarkup(await AdminInstanceHealth());
    expect(html).toContain("All checks pass");
    expect(html).not.toContain("Healthy check");
  });
});
