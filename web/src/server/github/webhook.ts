import { createHash } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { assertCleanupAllowsWork } from "@/server/cleanup-guards";
import { getDb, schema } from "@/server/db";
import { isUniqueViolation } from "@/server/db/errors";
import { assertGitRef, assertGitSha } from "@/server/deploy/build";
import { assertRepoAccess, RECONNECT_GITHUB, RepoAccessRefused } from "@/server/github/access";
import { GithubError } from "@/server/github/app";
import { attachPullRequest, closePullRequestPreviews } from "@/server/github/pulls";
import { anyPathWatched, changedPathsFromPush, watchPathsOf } from "@/server/github/watch-paths";
import { APP_STOPPED_CODE } from "@/server/deploy/app-state";
import { enqueueDeployment, hasPreviews, NO_PREVIEWS_NOTE } from "@/server/projects";
import { newId } from "@/server/crypto";
import { notifyDeploymentFinished } from "@/server/notify";
import { HttpError } from "@/server/http";
import { maintenanceError, maintenanceState } from "@/server/maintenance";

export type WebhookResult = {
  handled: boolean;
  deployments: string[];
  note?: string;
};

type PushPayload = {
  ref?: string;
  after?: string;
  deleted?: boolean;
  repository?: { full_name?: string };
  head_commit?: { message?: string; author?: { name?: string; username?: string } } | null;
  pusher?: { name?: string };
  installation?: { id?: number };
  /** The newest 20 commits of the push, with the files each one touched. */
  commits?: { added?: string[]; removed?: string[]; modified?: string[] }[];
};

const ZERO_SHA = /^0+$/;

/**
 * The GitHub projects cloned from this repository. Names are case-insensitive on GitHub and the project may store
 * them as typed. Another host can have the same owner/name, so its projects are left out.
 */
const sameRepo = (fullName: string) =>
  and(eq(schema.projects.sourceProvider, "github"), sql`lower(${schema.projects.repoFullName}) = ${fullName.toLowerCase()}`);

/**
 * Bind events to the project's installation or, for URL imports, to an installation its owner linked and whose
 * repository their own GitHub account can read. "reconnect": the link is the owner's, made before Egg recorded
 * which GitHub account made it.
 */
async function installationTrust(
  project: { userId: string; installationId: number | null },
  eventInstallationId: number | undefined,
  fullName: string
): Promise<"yes" | "no" | "reconnect"> {
  if (!eventInstallationId) return "yes";
  if (project.installationId) return project.installationId === eventInstallationId ? "yes" : "no";
  try {
    await assertRepoAccess(project.userId, eventInstallationId, fullName);
    return "yes";
  } catch (error) {
    if (error instanceof GithubError && error.status === 403) return error.message === RECONNECT_GITHUB ? "reconnect" : "no";
    throw error;
  }
}

/** A push that was refused has to be visible: a failed deployment, which its owner can redeploy, and its alert. */
async function recordRefusedPush(
  project: typeof schema.projects.$inferSelect,
  push: { branch: string; commitSha: string; commitMessage: string | null; author: string | null },
  reason: string
) {
  const db = await getDb();
  const id = newId();
  const env = push.branch === project.productionBranch ? "production" : "preview";
  const now = new Date();
  await db.insert(schema.deployments).values({
    id,
    projectId: project.id,
    env,
    state: "error",
    source: "webhook",
    ...push,
    port: env === "production" ? project.port : 0,
    releaseId: id,
    cleanedUp: true,
    error: `This push was not deployed. ${reason}`,
    createdAt: now,
    finishedAt: now,
  });
  void notifyDeploymentFinished(id);
}

/**
 * A push Egg could not take in at all (maintenance, or an error on our side). GitHub does not redeliver a failed
 * delivery, so without a record the push is simply gone: each project it would have deployed gets a failed
 * deployment its owner can redeploy. Never throws, as the caller is already answering with an error.
 */
export async function recordMissedPush(payload: unknown, reason: string) {
  try {
    const p = payload as PushPayload;
    const fullName = p.repository?.full_name;
    if (!fullName || !p.ref?.startsWith("refs/heads/") || p.deleted || !p.after || ZERO_SHA.test(p.after)) return;
    const branch = p.ref.slice("refs/heads/".length);
    if (!isSafeBranch(branch) || !isSafeSha(p.after)) return;
    const db = await getDb();
    const projects = await db.select().from(schema.projects).where(and(sameRepo(fullName), eq(schema.projects.autoDeploy, true)));
    const changed = changedPathsFromPush(p.commits);
    for (const project of projects) {
      try {
        const production = branch === project.productionBranch;
        const rules = watchPathsOf(project);
        if (production ? project.stoppedAt : !hasPreviews(project)) continue;
        if (rules && changed && !anyPathWatched(rules, changed)) continue;
        if ((await installationTrust(project, p.installation?.id, fullName)) === "no") continue;
        // Already recorded, or this commit got through for this project before the failure.
        const latest = await db
          .select({ sha: schema.deployments.commitSha })
          .from(schema.deployments)
          .where(and(eq(schema.deployments.projectId, project.id), eq(schema.deployments.branch, branch)))
          .orderBy(desc(schema.deployments.createdAt))
          .limit(1)
          .get();
        if (latest?.sha === p.after) continue;
        await assertCleanupAllowsWork(db, project.userId, project.id);
        await recordRefusedPush(project, pushOf(p, branch, p.after), `${reason} GitHub does not send it again by itself: redeploy this, or redeliver it from GitHub.`);
      } catch (err) {
        console.warn("could not record a missed push", project.id, err instanceof Error ? err.message : err);
      }
    }
  } catch (err) {
    console.warn("could not record a missed push", err instanceof Error ? err.message : err);
  }
}

const pushOf = (p: PushPayload, branch: string, commitSha: string) => ({
  branch,
  commitSha,
  commitMessage: p.head_commit?.message?.split("\n")[0]?.slice(0, 300) ?? null,
  author: p.head_commit?.author?.username ?? p.head_commit?.author?.name ?? p.pusher?.name ?? null,
});

/** Something broke, or GitHub did not answer, as opposed to Egg refusing this project: sending it again may work. */
const mayWorkLater = (error: unknown) => !(error instanceof HttpError) || error.status === 502;

/** A branch name that cannot be read by git as an option or as revision syntax (the rule the builder applies). */
export function isSafeBranch(name: unknown): name is string {
  try {
    assertGitRef(name as string);
    return true;
  } catch {
    return false;
  }
}

/** A full commit hash. */
export function isSafeSha(sha: unknown): sha is string {
  try {
    assertGitSha(sha as string);
    return true;
  } catch {
    return false;
  }
}

/** Deduplicate by body digest: GitHub's delivery header is not signed.
 * Only the one-way digest is retained, so a captured signed body can never replay. */
export async function claimDelivery(eventHash: string, now = new Date()): Promise<boolean> {
  const db = await getDb();
  const inserted = await db
    .insert(schema.githubWebhookEvents)
    .values({ eventHash, receivedAt: now })
    .onConflictDoNothing()
    .returning({ eventHash: schema.githubWebhookEvents.eventHash });
  return inserted.length === 1;
}

/** Forget a failed request so the exact signed body can be redelivered. */
export async function releaseDelivery(eventHash: string) {
  const db = await getDb();
  await db.delete(schema.githubWebhookEvents).where(eq(schema.githubWebhookEvents.eventHash, eventHash));
}

/** Validate payload shape before claiming its digest because GitHub does not sign the event header. */
export function matchesWebhookEventShape(event: string, payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const p = payload as Record<string, unknown>;
  const repo = p.repository && typeof p.repository === "object" ? (p.repository as Record<string, unknown>) : null;
  const fullName = typeof repo?.full_name === "string" && repo.full_name.includes("/");
  const installation = p.installation && typeof p.installation === "object" ? (p.installation as Record<string, unknown>) : null;
  const pull = p.pull_request && typeof p.pull_request === "object" ? (p.pull_request as Record<string, unknown>) : null;
  const changes = p.changes && typeof p.changes === "object" ? (p.changes as Record<string, unknown>) : null;
  const changedRepo = changes?.repository && typeof changes.repository === "object"
    ? (changes.repository as Record<string, unknown>)
    : null;

  switch (event) {
    case "ping":
      // Ping payloads vary by webhook type; reject clear signatures of other events.
      return !("ref" in p || "after" in p || "pull_request" in p || "installation" in p || "changes" in p);
    case "push":
      return fullName && typeof p.ref === "string" && p.ref.startsWith("refs/") &&
        typeof p.after === "string" && /^[0-9a-f]{40}$/i.test(p.after);
    case "installation":
      // Deletion is the only installation action this app mutates state for.
      return p.action === "deleted" && Number.isSafeInteger(installation?.id) && Number(installation?.id) > 0;
    case "pull_request": {
      const head = pull?.head && typeof pull.head === "object" ? (pull.head as Record<string, unknown>) : null;
      return fullName && ["opened", "reopened", "synchronize", "ready_for_review", "closed"].includes(String(p.action)) &&
        Number.isSafeInteger(pull?.number) &&
        Number(pull?.number) > 0 && typeof head?.ref === "string" && typeof head.sha === "string" &&
        /^[0-9a-f]{40}$/i.test(head.sha);
    }
    case "repository":
      return fullName && p.action === "renamed" && typeof changedRepo?.name === "object" &&
        !!changedRepo.name && typeof (changedRepo.name as Record<string, unknown>).from === "string";
    default:
      return false;
  }
}

/**
 * Turn a GitHub event into deployments. Pushes to a project's production
 * branch deploy to production; pushes to other branches build a preview.
 */
export async function handleGithubEvent(
  event: string,
  payload: unknown
): Promise<WebhookResult> {
  // The route checks before claiming replay state; check again here so a
  // window starting between those steps cannot start event side effects.
  if ((await maintenanceState()).active) throw maintenanceError();
  if (event === "ping") return { handled: true, deployments: [], note: "pong" };
  if (event === "installation") return handleInstallation(payload);
  if (event === "pull_request") return handlePullRequest(payload);
  if (event === "repository") return handleRepository(payload);
  if (event !== "push") return { handled: false, deployments: [], note: `ignored ${event}` };

  const p = payload as PushPayload;
  const fullName = p.repository?.full_name;
  if (!fullName || !p.ref?.startsWith("refs/heads/")) {
    return { handled: false, deployments: [], note: "not a branch push" };
  }
  const branch = p.ref.slice("refs/heads/".length);
  if (p.deleted || !p.after || ZERO_SHA.test(p.after)) {
    return { handled: false, deployments: [], note: "branch deleted" };
  }
  if (!isSafeBranch(branch) || !isSafeSha(p.after)) {
    return { handled: false, deployments: [], note: "unsupported branch name" };
  }

  const db = await getDb();
  const projects = await db
    .select()
    .from(schema.projects)
    .where(and(sameRepo(fullName), eq(schema.projects.autoDeploy, true)));

  // The repository paths this push touched (null when the payload does not say,
  // e.g. GitHub truncates the commit list), computed once for every project.
  const changed = changedPathsFromPush(p.commits);
  const created: string[] = [];
  let failure: unknown = null;
  let skippedByWatchPaths = 0;
  let skippedStopped = 0;
  let skippedPreviews = 0;
  for (const project of projects) {
    // One project failing releases the delivery, so remember which projects already had their turn.
    const turn = `project:${createHash("sha256").update(project.id).update("\0").update(JSON.stringify(p)).digest("hex")}`;
    let claimed = false;
    const push = pushOf(p, branch, p.after);
    try {
      // Only trust events for installations the project's owner can use.
      const trust = await installationTrust(project, p.installation?.id, fullName);
      if (trust === "no") continue;

      if (branch !== project.productionBranch && !hasPreviews(project)) {
        skippedPreviews++;
        continue;
      }

      // A production deploy would start an app its owner stopped, so a push does not.
      if (project.stoppedAt && branch === project.productionBranch) {
        skippedStopped++;
        continue;
      }

      // A project with watch paths only deploys for pushes that touch a watched
      // path; an unknown change set deploys anyway, so filtering never loses a
      // build it cannot judge.
      const rules = watchPathsOf(project);
      if (rules && changed && !anyPathWatched(rules, changed)) {
        skippedByWatchPaths++;
        continue;
      }

      // A push that is already queued or running for this commit is a retry.
      const dup = await db
        .select({ id: schema.deployments.id })
        .from(schema.deployments)
        .where(
          and(
            eq(schema.deployments.projectId, project.id),
            eq(schema.deployments.branch, branch),
            eq(schema.deployments.commitSha, p.after),
            inArray(schema.deployments.state, ["queued", "building", "deploying"])
          )
        )
        .get();
      if (dup) continue;

      claimed = await claimDelivery(turn);
      if (!claimed) continue;

      if (trust === "reconnect") {
        await recordRefusedPush(project, push, RECONNECT_GITHUB);
        continue;
      }
      const dep = await enqueueDeployment(project, {
        env: branch === project.productionBranch ? "production" : "preview",
        source: "webhook",
        ...push,
      });
      created.push(dep.id);
    } catch (err) {
      if (claimed && !(err instanceof RepoAccessRefused)) await releaseDelivery(turn);
      // Maintenance starting mid-fan-out is a whole-event failure: the route answers 503, releases the replay
      // digest and records the projects that missed it. GitHub does not redeliver by itself.
      if (err instanceof HttpError && err.code === "maintenance") throw err;
      // The unique index caught a racing duplicate of the same commit. Anything
      // else is one project's failure; log it and keep the rest deploying.
      if (isUniqueViolation(err)) continue;
      // Stopped after the project was read.
      if (err instanceof HttpError && err.code === APP_STOPPED_CODE) {
        skippedStopped++;
        continue;
      }
      if (err instanceof RepoAccessRefused) {
        await recordRefusedPush(project, push, err.message);
        continue;
      }
      if (mayWorkLater(err)) failure ??= err;
      // Refused for this project: redelivering would not be asked for, so say so where its owner looks.
      else if (claimed && err instanceof HttpError && err.code !== "cleanup_in_progress") await recordRefusedPush(project, push, err.message);
      console.warn("push deploy failed", project.id, err instanceof Error ? err.message : err);
    }
  }
  // Thrown only after every project had its turn. The route then records the ones that missed out and forgets the
  // delivery, so it can be redelivered by hand; projects already deployed by it are skipped.
  if (failure) throw failure;
  const notes = [
    ...(skippedByWatchPaths > 0 ? [`skipped ${skippedByWatchPaths} project(s) with no watched path changes`] : []),
    ...(skippedStopped > 0 ? [`skipped ${skippedStopped} stopped project(s): press Start in their settings to run them again`] : []),
    ...(skippedPreviews > 0 ? [NO_PREVIEWS_NOTE] : []),
  ];
  return { handled: true, deployments: created, ...(notes.length > 0 ? { note: notes.join("; ") } : {}) };
}

type PullPayload = {
  action?: string;
  repository?: { full_name?: string };
  installation?: { id?: number };
  pull_request?: {
    number?: number;
    draft?: boolean;
    updated_at?: string;
    head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
  };
};

/** Count pull-request events once per project/action/number/update time so webhook retries do not duplicate stats. */
async function recordPullRequestEvents(
  db: Awaited<ReturnType<typeof getDb>>,
  projectIds: string[],
  action: string,
  number: number,
  updatedAt: string | undefined,
  fallbackKey: string,
  now: Date
) {
  if (projectIds.length === 0) return;
  // The window can open during this loop; a throw here releases the replay digest.
  if ((await maintenanceState()).active) throw maintenanceError();
  for (const projectId of projectIds) {
    const id = createHash("sha256")
      .update(JSON.stringify([projectId, action, number, updatedAt ?? fallbackKey]))
      .digest("hex");
    await db
      .insert(schema.pullRequestEvents)
      .values({ id, projectId, action, number, createdAt: now })
      .onConflictDoNothing();
  }
}

const BUILD_ACTIONS = new Set(["opened", "reopened", "synchronize", "ready_for_review"]);

/** Same-repository pull requests link to previews and clean them up on close; forks are never built. */
async function handlePullRequest(payload: unknown): Promise<WebhookResult> {
  const p = payload as PullPayload;
  const fullName = p.repository?.full_name;
  const pr = p.pull_request;
  const number = pr?.number;
  const branch = pr?.head?.ref;
  const sha = pr?.head?.sha;
  if (!fullName || !pr || !number || !branch || !sha) {
    return { handled: false, deployments: [], note: "incomplete pull request event" };
  }
  const action = p.action ?? "";
  if (!isSafeBranch(branch) || !isSafeSha(sha)) {
    return { handled: false, deployments: [], note: "unsupported branch name" };
  }
  if (action !== "closed" && !BUILD_ACTIONS.has(action)) {
    return { handled: false, deployments: [], note: `ignored pull_request ${action}` };
  }

  const db = await getDb();
  const projects = await db
    .select()
    .from(schema.projects)
    .where(sameRepo(fullName));
  const trusted: typeof projects = [];
  for (const x of projects) {
    if ((await installationTrust(x, p.installation?.id, fullName)) === "yes") trusted.push(x);
  }
  // Recorded before the build path, for every pull request event (forks and drafts too).
  // Build side effects below are unchanged.
  await recordPullRequestEvents(
    db,
    trusted.map((x) => x.id),
    action,
    number,
    pr.updated_at,
    sha,
    new Date()
  );

  if (action === "closed") {
    // Not awaited: it talks to the user's server, and GitHub wants a quick answer.
    for (const project of trusted) void closePullRequestPreviews(project.id, number).catch((err) => {
      console.warn("pull request cleanup failed", err instanceof Error ? err.message : err);
    });
    return { handled: true, deployments: [], note: "pull request closed" };
  }

  if (pr.head?.repo?.full_name !== fullName) {
    return { handled: false, deployments: [], note: "pull request from a fork is not built" };
  }
  if (pr.draft) return { handled: false, deployments: [], note: "draft pull request" };

  const created: string[] = [];
  let failure: unknown = null;
  for (const project of trusted) {
    if (!project.autoDeploy || branch === project.productionBranch || !hasPreviews(project)) continue;
    try {
      const existing = await attachPullRequest(project.id, branch, sha, number);
      if (existing) continue;
      const dep = await enqueueDeployment(project, {
        env: "preview",
        source: "webhook",
        branch,
        commitSha: sha,
        prNumber: number,
      });
      created.push(dep.id);
    } catch (err) {
      // Maintenance starting mid-fan-out must fail the whole event, not just this
      // project, so the route releases the digest and it can be redelivered by hand.
      if (err instanceof HttpError && err.code === "maintenance") throw err;
      // The unique index caught a racing duplicate of the same commit. Anything
      // else is one project's failure; log it and keep the rest deploying.
      if (isUniqueViolation(err)) continue;
      if (mayWorkLater(err)) failure ??= err;
      else if (err instanceof HttpError && err.code !== "cleanup_in_progress") {
        await recordRefusedPush(project, { branch, commitSha: sha, commitMessage: null, author: null }, err.message);
      }
      console.warn("pull request deploy failed", project.id, err instanceof Error ? err.message : err);
    }
  }
  if (failure) throw failure;
  return { handled: true, deployments: created };
}

/** Follow GitHub renames only for projects under the old name that this installation may access. */
async function handleRepository(payload: unknown): Promise<WebhookResult> {
  const p = payload as {
    action?: string;
    changes?: { repository?: { name?: { from?: string } } };
    repository?: { full_name?: string };
    installation?: { id?: number };
  };
  const newName = p.repository?.full_name;
  const oldRepo = p.changes?.repository?.name?.from;
  if (p.action !== "renamed" || !newName || !oldRepo || !newName.includes("/")) {
    return { handled: false, deployments: [], note: `ignored repository ${p.action}` };
  }
  const owner = newName.split("/")[0];
  const oldName = `${owner}/${oldRepo}`;

  const db = await getDb();
  const projects = await db.select().from(schema.projects).where(sameRepo(oldName));
  let renamed = 0;
  for (const project of projects) {
    if ((await installationTrust(project, p.installation?.id, newName)) !== "yes") continue;
    // The dispatcher checked maintenance before this event, and this loop awaits
    // between projects; the window can open mid-fan-out, so re-check before every
    // rewrite. A throw releases the replay digest, so the delivery can be redelivered by hand.
    if ((await maintenanceState()).active) throw maintenanceError();
    // Keep the clone URL pointing at the same host, with the new path.
    let repoUrl = project.repoUrl;
    try {
      const url = new URL(project.repoUrl);
      url.pathname = `/${newName}${/\.git$/i.test(url.pathname) ? ".git" : ""}`;
      repoUrl = url.toString();
    } catch {
      // Leave an unparseable URL as it was.
    }
    await db
      .update(schema.projects)
      .set({ repoFullName: newName, repoUrl })
      .where(eq(schema.projects.id, project.id));
    renamed++;
  }
  return { handled: true, deployments: [], note: `renamed ${renamed} project(s)` };
}

async function handleInstallation(payload: unknown): Promise<WebhookResult> {
  const p = payload as { action?: string; installation?: { id?: number } };
  if (p.action === "deleted" && p.installation?.id) {
    const db = await getDb();
    // The dispatcher checked maintenance before this event; check again before
    // each write, as the window can open between them. A throw releases the
    // replay digest, so a redelivery by hand re-runs the delete as a no-op.
    if ((await maintenanceState()).active) throw maintenanceError();
    await db
      .delete(schema.githubInstallations)
      .where(eq(schema.githubInstallations.id, p.installation.id));
    // Projects keep their record but lose private-repo access until relinked.
    if ((await maintenanceState()).active) throw maintenanceError();
    await db
      .update(schema.projects)
      .set({ installationId: null })
      .where(eq(schema.projects.installationId, p.installation.id));
    return { handled: true, deployments: [], note: "installation removed" };
  }
  return { handled: false, deployments: [], note: `ignored installation ${p.action}` };
}
