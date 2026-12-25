import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";

const pages = vi.hoisted(() => ({ total: 1 }));

vi.mock("@/server/auth/current", () => ({ getCurrentUser: vi.fn(async () => ({ id: "repo-list" })), requireUser: vi.fn() }));
vi.mock("@/server/maintenance", () => ({ maintenanceExemptRequest: () => true, maintenanceState: vi.fn(), maintenanceError: vi.fn() }));
vi.mock("@/server/providers/connections", () => ({
  CONNECTABLE_PROVIDERS: ["gitlab", "forgejo", "codeberg", "bitbucket"],
  providerClientForUser: async () => ({
    listRepositories: async (page: number) => ({ repositories: [{ id: page }], nextPage: page < pages.total ? page + 1 : null }),
  }),
}));

const list = async (total: number) => {
  pages.total = total;
  const res = await GET(new NextRequest("http://localhost:3000/api/providers/forgejo/repositories?connectionId=c"), {
    params: Promise.resolve({ provider: "forgejo" }),
  });
  return { status: res.status, body: (await res.json()) as { repositories: { id: number }[]; truncated: boolean } };
};

describe("listing a provider's repositories", () => {
  it("returns every page within the limit", async () => {
    const { status, body } = await list(20);
    expect(status).toBe(200);
    expect(body.repositories).toHaveLength(20);
    expect(body.truncated).toBe(false);
  });

  it("returns the first pages of a larger account and says the list is cut short", async () => {
    const { status, body } = await list(21);
    expect(status).toBe(200);
    expect(body.repositories).toHaveLength(20);
    expect(body.truncated).toBe(true);
  });
});
