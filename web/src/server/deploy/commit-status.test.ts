import { beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderApi, type ProviderTransport } from "../providers/api";
import { reportCommitStatus, type CommitStatusProject } from "./commit-status";

const connectionMocks = vi.hoisted(() => ({
  providerClientForUser: vi.fn(),
  publicProviderClient: vi.fn(),
}));

vi.mock("../providers/connections", () => ({
  providerClientForUser: connectionMocks.providerClientForUser,
  publicProviderClient: connectionMocks.publicProviderClient,
  repositoryNameFromUrl: (repoUrl: string) => new URL(repoUrl).pathname.replace(/^\//, "").replace(/\/$/, "").replace(/\.git$/, ""),
}));

type ApiKind = "gitlab" | "forgejo" | "codeberg";
type Request = Parameters<ProviderTransport>[0];
const SHA = "a".repeat(40);
const TARGET_URL = "https://deploy.example/deployments/123?view=full";
const HOSTS: Record<ApiKind, string> = {
  gitlab: "https://gitlab.example.test",
  forgejo: "https://git.example.test",
  codeberg: "https://codeberg.org",
};

async function* emptyBody(): AsyncGenerator<Uint8Array> {}

function clientFor(kind: ApiKind, requests: Request[], token?: string, status = 201) {
  return createProviderApi({
    kind,
    instance: HOSTS[kind],
    headers: token ? { authorization: `Bearer ${token}` } : undefined,
    resolve: async () => ["93.184.216.34"],
    transport: async (request) => {
      requests.push(request);
      return { status, body: emptyBody() };
    },
  });
}

function connectedProject(provider: ApiKind): CommitStatusProject {
  return {
    sourceProvider: provider,
    providerConnectionId: "connection-1",
    userId: "user-1",
    repoFullName: provider === "gitlab" ? "group/subgroup/repo" : "owner/repo",
    providerHost: HOSTS[provider],
  };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("reportCommitStatus", () => {
  it.each([
    ["pending", "pending"],
    ["success", "success"],
    ["failure", "failed"],
  ] as const)("maps GitLab %s to %s and encodes the endpoint", async (state, providerState) => {
    const requests: Request[] = [];
    connectionMocks.providerClientForUser.mockResolvedValue(clientFor("gitlab", requests, "gitlab-token"));

    await expect(reportCommitStatus(connectedProject("gitlab"), SHA, state, TARGET_URL)).resolves.toEqual({ reported: true });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "POST",
      path: `/api/v4/projects/group%2Fsubgroup%2Frepo/statuses/${SHA}?state=${providerState}&name=Egg%20deploy&target_url=${encodeURIComponent(TARGET_URL)}`,
      headers: { authorization: "Bearer gitlab-token" },
    });
    expect(requests[0].body).toBeUndefined();
    expect(connectionMocks.providerClientForUser).toHaveBeenCalledWith("user-1", "connection-1", "gitlab");
  });

  it.each([
    ["forgejo", "pending"],
    ["forgejo", "success"],
    ["forgejo", "failure"],
    ["codeberg", "pending"],
    ["codeberg", "success"],
    ["codeberg", "failure"],
  ] as const)("posts %s %s status JSON with its kind's bearer auth", async (provider, state) => {
    const requests: Request[] = [];
    connectionMocks.providerClientForUser.mockResolvedValue(clientFor(provider, requests, `${provider}-token`));

    await expect(reportCommitStatus(connectedProject(provider), SHA, state, TARGET_URL)).resolves.toEqual({ reported: true });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "POST",
      path: `/api/v1/repos/owner/repo/statuses/${SHA}`,
      headers: {
        authorization: `Bearer ${provider}-token`,
        "content-type": "application/json",
      },
    });
    expect(JSON.parse(requests[0].body ?? "null")).toEqual({ state, context: "egg/deploy", target_url: TARGET_URL });
    expect(requests[0].headers["content-length"]).toBe(String(Buffer.byteLength(requests[0].body ?? "")));
    expect(connectionMocks.providerClientForUser).toHaveBeenCalledWith("user-1", "connection-1", provider);
  });

  it("uses the public provider client when a repository has no stored connection", async () => {
    const requests: Request[] = [];
    connectionMocks.publicProviderClient.mockImplementation((provider: ApiKind) => clientFor(provider, requests));
    const project: CommitStatusProject = {
      sourceProvider: "codeberg",
      providerConnectionId: null,
      userId: "user-1",
      repoUrl: "https://codeberg.org/owner/repo.git",
    };

    await expect(reportCommitStatus(project, SHA, "success", TARGET_URL)).resolves.toEqual({ reported: true });

    expect(connectionMocks.publicProviderClient).toHaveBeenCalledWith("codeberg", project.repoUrl);
    expect(requests[0].headers.authorization).toBeUndefined();
  });

  it.each(["github", "generic"] as const)("returns a no-op for %s", async (sourceProvider) => {
    await expect(reportCommitStatus({ sourceProvider, userId: "user-1" }, SHA, "success", TARGET_URL)).resolves.toEqual({ reported: false });
    expect(connectionMocks.providerClientForUser).not.toHaveBeenCalled();
    expect(connectionMocks.publicProviderClient).not.toHaveBeenCalled();
  });

  it("propagates provider request failures", async () => {
    const requests: Request[] = [];
    connectionMocks.providerClientForUser.mockResolvedValue(clientFor("forgejo", requests, "forgejo-token", 503));

    await expect(reportCommitStatus(connectedProject("forgejo"), SHA, "failure", TARGET_URL)).rejects.toThrow("Invalid provider API response or request");
  });
});
