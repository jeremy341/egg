import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Both components call the server only from event handlers; the render needs no network.
vi.mock("@/components/api", () => ({ api: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => createElement("a", { href, ...rest }, children),
}));

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

const maintenance = { enabled: false, active: false, message: "", startsAt: null, endsAt: null, updatedAt: null };

const overview = {
  users: 1234,
  projects: 56,
  servers: 7,
  maintenance,
  jobs: [
    { state: "queued", count: 2 },
    { state: "running", count: 1 },
  ],
  cleanup: [],
  reports: [{ state: "new", count: 3 }],
  events: [{ id: "e1", at: "2026-11-10T12:00:00.000Z" }],
};

describe("AdminDashboard", async () => {
  const { AdminDashboard } = await import("./admin-dashboard");
  const render = (o: typeof overview) => renderToStaticMarkup(createElement(AdminDashboard, { initial: o as never }));
  const html = render(overview);

  it("lists each queue's counts by state, and says so when a queue has none", () => {
    expect(text(html)).toContain("queued 2");
    expect(text(html)).toContain("running 1");
    expect(text(html)).toContain("new 3");
    expect(text(html)).toContain("No records yet.");
  });

});
