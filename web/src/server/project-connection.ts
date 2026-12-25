import { and, asc, eq } from "drizzle-orm";
import { assertAccountCanWrite } from "@/server/account-standing";
import { assertCleanupAllowsWork } from "@/server/cleanup-guards";
import { getDb, schema, withLockRetry } from "@/server/db";
import { assertRepoAccess } from "@/server/github/access";
import { assertInstallationOwned, GithubError, userInstallations, verifyGithubRepositoryBranch } from "@/server/github/app";
import { HttpError, notFound } from "@/server/http";
import { getProjectAtLevel, type ProjectRow } from "@/server/projects";
import { providerClientForUser, publicProviderClient, validateProviderSource } from "@/server/providers/connections";

/**
 * Which Git credential a project deploys with, and how its owner swaps it.
 *
 * A project keeps pointing at the previous owner's connection after a handover. Deployments
 * open credentials as the project's owner, so that connection is only ever the owner's own
 * to replace: an organization admin can neither pick the owner's credential nor lend theirs.
 */

const PROVIDERS = ["github", "gitlab", "forgejo", "codeberg", "bitbucket"] as const;
type ConnectableProvider = (typeof PROVIDERS)[number];

export type ConnectionView = {
  provider: ConnectableProvider;
  repo: string;
  /** "other": it belongs to someone else, such as the previous owner. Whose it is, and its name, are not shown. */
  holder: "you" | "other" | "none";
  currentId: string | null;
  /** The caller's own connections that could serve this repository. */
  options: { id: string; label: string }[];
  /** Whether the repository may be read without a connection. Checked again when it is chosen. */
  publicAllowed: boolean;
};

type Dependencies = {
  provider?: Parameters<typeof providerClientForUser>[3];
  verifyGithub?: typeof verifyGithubRepositoryBranch;
};

async function ownedSource(userId: string, projectId: string) {
  // Outsiders get 404 and people without the admin role 403, as for every project action.
  const project = await getProjectAtLevel(userId, projectId, "admin");
  if (project.userId !== userId) {
    throw new HttpError(403, "Only the project's owner can change its Git connection, because Egg deploys with the owner's credentials.", "forbidden");
  }
  const provider = PROVIDERS.find((p) => p === project.sourceProvider);
  if (!provider || !project.repoFullName || project.deploymentMode === "image" || project.prebuiltImage !== null) {
    throw new HttpError(400, "This project does not deploy from a connected Git provider.", "validation");
  }
  return { project, provider, repo: project.repoFullName };
}

/** The origin a connection must point at. The token is never sent anywhere else. */
function repoOrigin(project: ProjectRow): string | null {
  try {
    return new URL(project.repoUrl).origin;
  } catch {
    return null;
  }
}

export async function getProjectConnection(userId: string, projectId: string): Promise<ConnectionView> {
  const { project, provider, repo } = await ownedSource(userId, projectId);
  let currentId: string | null;
  let options: { id: string; label: string }[];
  if (provider === "github") {
    currentId = project.installationId === null ? null : String(project.installationId);
    options = (await userInstallations(userId)).map((row) => ({ id: String(row.id), label: row.accountLogin }));
  } else {
    currentId = project.providerConnectionId;
    const db = await getDb();
    const rows = await db
      .select({ id: schema.providerConnections.id, label: schema.providerConnections.label, host: schema.providerConnections.host })
      .from(schema.providerConnections)
      .where(and(eq(schema.providerConnections.userId, userId), eq(schema.providerConnections.provider, provider)))
      .orderBy(asc(schema.providerConnections.createdAt));
    const origin = repoOrigin(project);
    options = rows.filter((row) => row.host === origin).map((row) => ({ id: row.id, label: `${row.label} · ${row.host}` }));
  }
  const holder = currentId === null ? "none" : options.some((o) => o.id === currentId) ? "you" : "other";
  // Someone else's connection id is of no use to the caller, so it is not returned.
  return { provider, repo, holder, currentId: holder === "you" ? currentId : null, options, publicAllowed: provider !== "github" };
}

/** Prove that `connectionId` is the owner's and really opens this repository and branch. Changes nothing. */
async function verifyChoice(
  userId: string,
  source: Awaited<ReturnType<typeof ownedSource>>,
  connectionId: string | null,
  deps: Dependencies
): Promise<void> {
  const { project, provider, repo } = source;
  if (provider === "github") {
    if (connectionId === null) throw new HttpError(400, "Choose a GitHub installation.", "validation");
    const id = /^[1-9]\d{0,15}$/.test(connectionId) ? Number(connectionId) : 0;
    try {
      await assertInstallationOwned(userId, id);
    } catch (error) {
      // The same answer for a missing installation and for somebody else's.
      if (error instanceof GithubError) throw notFound("Connection not found");
      throw error;
    }
    try {
      await assertRepoAccess(userId, id, repo);
    } catch (error) {
      if (error instanceof GithubError) throw new HttpError(error.status === 403 ? 400 : 502, error.message, error.status === 403 ? "validation" : "github");
      throw error;
    }
    let found: { fullName: string };
    try {
      found = await (deps.verifyGithub ?? verifyGithubRepositoryBranch)(id, repo, project.productionBranch);
    } catch (error) {
      if (error instanceof GithubError && (error.status === 403 || error.status === 404)) {
        throw new HttpError(400, "The connection cannot access that repository and branch.", "validation");
      }
      if (error instanceof GithubError) throw new HttpError(502, "GitHub could not confirm that repository. Try again later.", "github");
      throw error;
    }
    if (found.fullName.toLowerCase() !== repo.toLowerCase()) {
      throw new HttpError(400, "The connection cannot access that repository and branch.", "validation");
    }
    return;
  }

  if (connectionId !== null) {
    const db = await getDb();
    const chosen = await db
      .select({ host: schema.providerConnections.host })
      .from(schema.providerConnections)
      .where(
        and(
          eq(schema.providerConnections.id, connectionId),
          eq(schema.providerConnections.userId, userId),
          eq(schema.providerConnections.provider, provider)
        )
      )
      .get();
    // The same answer for a missing connection and for somebody else's.
    if (!chosen) throw notFound("Connection not found");
    // The token goes to the server the connection was made for. Never let it be aimed at another one.
    if (chosen.host !== repoOrigin(project)) {
      throw new HttpError(400, "That connection is for a different Git server than this repository's.", "validation");
    }
  }
  const api =
    connectionId === null
      ? publicProviderClient(provider, project.repoUrl, deps.provider)
      : await providerClientForUser(userId, connectionId, provider, deps.provider);
  // The clone URL has to match exactly, so a connection to another host cannot redirect the project.
  await validateProviderSource(api, { repoFullName: repo, repoUrl: project.repoUrl, productionBranch: project.productionBranch }, connectionId === null);
}

/** Point the project at one of the owner's own connections, or at none for a public repository. The repository stays the same. */
export async function replaceProjectConnection(
  userId: string,
  projectId: string,
  connectionId: string | null,
  deps: Dependencies = {},
  now = new Date()
): Promise<ConnectionView> {
  await assertAccountCanWrite(userId);
  const source = await ownedSource(userId, projectId);
  const { project, provider } = source;
  const github = provider === "github";
  const currentId = github ? (project.installationId === null ? null : String(project.installationId)) : project.providerConnectionId;
  if (currentId === connectionId) throw new HttpError(400, "The project already uses that connection.", "invalid");
  const before = (await getProjectConnection(userId, projectId)).holder;
  await verifyChoice(userId, source, connectionId, deps);

  const db = await getDb();
  await withLockRetry(() =>
    db.transaction(async (tx) => {
      await assertAccountCanWrite(userId, { db: tx });
      await assertCleanupAllowsWork(tx, userId, projectId);
      // The provider was asked outside this transaction. Anything the answer depended on must still hold.
      const live = await tx.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get();
      if (
        !live ||
        live.userId !== userId ||
        live.sourceProvider !== project.sourceProvider ||
        live.repoUrl !== project.repoUrl ||
        live.productionBranch !== project.productionBranch ||
        live.installationId !== project.installationId ||
        live.providerConnectionId !== project.providerConnectionId
      ) {
        throw new HttpError(409, "The project changed while the connection was checked. Try again.", "conflict");
      }
      if (connectionId !== null) {
        const mine = github
          ? await tx
              .select({ id: schema.githubInstallations.id })
              .from(schema.githubInstallations)
              .where(and(eq(schema.githubInstallations.id, Number(connectionId)), eq(schema.githubInstallations.userId, userId)))
              .get()
          : await tx
              .select({ id: schema.providerConnections.id })
              .from(schema.providerConnections)
              .where(and(eq(schema.providerConnections.id, connectionId), eq(schema.providerConnections.userId, userId)))
              .get();
        if (!mine) throw notFound("Connection not found");
      }
      await tx
        .update(schema.projects)
        .set(
          github
            ? { installationId: Number(connectionId), updatedAt: now }
            : // The webhook secret was set up with the old connection, so whoever knew it loses it, as on disconnect.
              { providerConnectionId: connectionId, providerWebhookSecretEnc: null, autoDeploy: false, updatedAt: now }
        )
        .where(eq(schema.projects.id, projectId));
      await tx.insert(schema.auditLog).values({
        userId,
        action: "project.connection",
        target: projectId,
        meta: JSON.stringify({ provider, from: before, to: connectionId === null ? "none" : "you" }),
        level: live.orgId === null ? "app" : "organization",
        orgId: live.orgId,
        at: now,
      });
    })
  );
  return getProjectConnection(userId, projectId);
}
