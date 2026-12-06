import { providerClientForUser, publicProviderClient, repositoryNameFromUrl } from "../providers/connections";

export type CommitStatusState = "pending" | "success" | "failure";
export type CommitStatusProject = {
  sourceProvider: "github" | "gitlab" | "forgejo" | "codeberg" | "generic";
  providerConnectionId?: string | null;
  userId: string;
  repoFullName?: string | null;
  repoUrl?: string | null;
  /** Provider instance origin, such as https://git.example.com. */
  providerHost?: string | null;
};

/**
 * Reports deployment state to supported Git commit-status APIs. GitHub and generic
 * repositories return { reported: false }. Provider and network failures are thrown
 * to the caller so deployment orchestration can decide how to record or surface them.
 */
export async function reportCommitStatus(
  input: CommitStatusProject,
  sha: string,
  state: CommitStatusState,
  targetUrl: string,
): Promise<{ reported: true } | { reported: false }> {
  const provider = input.sourceProvider;
  if (provider === "github" || provider === "generic") return { reported: false };
  if (provider !== "gitlab" && provider !== "forgejo" && provider !== "codeberg") throw new Error("Unsupported commit status provider");

  const repoFullName = input.repoFullName?.trim() || (input.repoUrl ? repositoryNameFromUrl(input.repoUrl) : "");
  if (!repoFullName) throw new Error("Repository identity is required to report commit status");

  const hasConnection = input.providerConnectionId != null;
  let repoUrl = input.repoUrl ?? undefined;
  if (input.providerHost && repoUrl) {
    if (providerOrigin(input.providerHost) !== new URL(repoUrl).origin) throw new Error("Provider host does not match repository URL");
  }
  if (!hasConnection && !repoUrl) {
    const host = input.providerHost ?? (provider === "gitlab" ? "https://gitlab.com" : provider === "codeberg" ? "https://codeberg.org" : undefined);
    if (!host) throw new Error("Provider host or repository URL is required for a public repository");
    repoUrl = `${providerOrigin(host)}/${repoFullName}.git`;
  }

  const client = hasConnection
    ? await providerClientForUser(input.userId, input.providerConnectionId!, provider)
    : publicProviderClient(provider, repoUrl!);
  await client.writeCommitStatus(repoFullName, sha, state, targetUrl);
  return { reported: true };
}

function providerOrigin(host: string): string {
  const value = /^[a-z][a-z\d+.-]*:\/\//i.test(host) ? host : `https://${host}`;
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Invalid provider host"); }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("Invalid provider host");
  return url.origin;
}
