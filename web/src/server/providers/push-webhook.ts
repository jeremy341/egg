import { and, eq, inArray } from "drizzle-orm";
import { sha256Hex } from "@/server/crypto";
import { getDb, schema } from "@/server/db";
import { isUniqueViolation } from "@/server/db/errors";
import { isSafeBranch, isSafeSha, claimDelivery, releaseDelivery } from "@/server/github/webhook";
import { changedPathsFromPush, anyPathWatched, watchPathsOf } from "@/server/github/watch-paths";
import { HttpError, notFound } from "@/server/http";
import { maintenanceError, maintenanceState } from "@/server/maintenance";
import { APP_STOPPED_CODE, STOPPED_PUSH_NOTE } from "@/server/deploy/app-state";
import { enqueueDeployment } from "@/server/projects";

type Provider = "gitlab" | "gitea" | "forgejo" | "generic";
type PathCommit = { added: string[]; removed: string[]; modified: string[] };

export type GenericPushWebhookPayload = {
  ref: string;
  after: string;
  deleted?: boolean;
  commits?: Array<{ added?: string[]; removed?: string[]; modified?: string[] }>;
  head_commit?: { message?: string; author?: { name?: string; username?: string } };
  pusher?: string | { name?: string; username?: string; login?: string };
};

export type NormalizedPush = {
  provider: Provider;
  branch: string;
  sha: string;
  deleted: boolean;
  commitMessage: string | null;
  author: string | null;
  commits: PathCommit[] | undefined;
};

export type PushNormalizationResult =
  | { handled: true; push: NormalizedPush }
  | { handled: false; note: string };

export type PushWebhookResult = {
  handled: boolean;
  deployments: string[];
  note?: string;
};

const TOKEN_PREFIX = "ndh_";
const ZERO_SHA = /^0+$/;
const MAX_REF_CHARS = 512;
const MAX_SHA_CHARS = 128;
const MAX_MESSAGE_CHARS = 10_000;
const MAX_AUTHOR_CHARS = 2_000;
const MAX_PATH_CHARS = 2_048;
const MAX_COMMITS = 5_000;

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function boundedString(value: unknown, max: number): { valid: boolean; value: string | null } {
  if (typeof value !== "string") return { valid: true, value: null };
  if (value.length > max) return { valid: false, value: null };
  return { valid: true, value };
}

function eventFor(headers: Headers): { provider: Provider; isPush: boolean } {
  // Prefer Forgejo's distinct header when present; Codeberg and Gitea share the Gitea event header.
  const forgejo = headers.get("x-forgejo-event");
  const gitlab = headers.get("x-gitlab-event");
  const gitea = headers.get("x-gitea-event");
  if (forgejo !== null) return { provider: "forgejo", isPush: forgejo.length <= 100 && forgejo.trim().toLowerCase() === "push" };
  if (gitlab !== null) {
    const event = gitlab.length <= 100 ? gitlab.trim().toLowerCase() : "";
    return { provider: "gitlab", isPush: event === "push hook" || event === "push" };
  }
  if (gitea !== null) return { provider: "gitea", isPush: gitea.length <= 100 && gitea.trim().toLowerCase() === "push" };
  return { provider: "generic", isPush: true };
}

function normalizeCommits(value: unknown): { valid: boolean; commits: PathCommit[] | undefined } {
  if (value === undefined || value === null) return { valid: true, commits: undefined };
  if (!Array.isArray(value) || value.length > MAX_COMMITS) return { valid: false, commits: undefined };
  const commits: PathCommit[] = [];
  for (const rawCommit of value) {
    const source = recordOf(rawCommit);
    if (!source) continue;
    const commit: PathCommit = { added: [], removed: [], modified: [] };
    for (const key of ["added", "removed", "modified"] as const) {
      const paths = source[key];
      if (!Array.isArray(paths)) continue;
      for (const rawPath of paths) {
        if (typeof rawPath !== "string") continue;
        if (rawPath.length > MAX_PATH_CHARS) return { valid: false, commits: undefined };
        commit[key].push(rawPath);
      }
    }
    commits.push(commit);
  }
  return { valid: true, commits };
}

function authorFrom(payload: Record<string, unknown>, commit: Record<string, unknown> | null): { valid: boolean; author: string | null } {
  const commitAuthor = recordOf(commit?.author);
  const pusher = recordOf(payload.pusher);
  const pusherString = boundedString(payload.pusher, MAX_AUTHOR_CHARS);
  const candidates = [
    boundedString(commitAuthor?.username, MAX_AUTHOR_CHARS),
    boundedString(commitAuthor?.name, MAX_AUTHOR_CHARS),
    pusherString,
    boundedString(pusher?.username, MAX_AUTHOR_CHARS),
    boundedString(pusher?.name, MAX_AUTHOR_CHARS),
    boundedString(pusher?.login, MAX_AUTHOR_CHARS),
    boundedString(payload.user_username, MAX_AUTHOR_CHARS),
    boundedString(payload.user_name, MAX_AUTHOR_CHARS),
  ];
  if (candidates.some((candidate) => !candidate.valid)) return { valid: false, author: null };
  return { valid: true, author: candidates.find((candidate) => candidate.value)?.value ?? null };
}

export function normalizePushPayload(headers: Headers, rawPayload: unknown): PushNormalizationResult {
  const event = eventFor(headers);
  if (!event.isPush) return { handled: false, note: "ignored non-push event" };
  const payload = recordOf(rawPayload);
  if (!payload) return { handled: false, note: "invalid push payload" };
  if (event.provider === "gitlab" && payload.object_kind !== "push") {
    return { handled: false, note: "invalid push payload" };
  }

  const ref = boundedString(payload.ref, MAX_REF_CHARS);
  if (!ref.valid || !ref.value || !ref.value.startsWith("refs/heads/")) {
    return { handled: false, note: "not a branch push" };
  }
  const branch = ref.value.slice("refs/heads/".length);
  if (!isSafeBranch(branch) || /[<>]/.test(branch)) return { handled: false, note: "unsupported branch name" };

  const after = boundedString(payload.after, MAX_SHA_CHARS);
  if (!after.valid) return { handled: false, note: "invalid push payload" };
  if (payload.deleted === true || (after.value && ZERO_SHA.test(after.value))) {
    return { handled: false, note: "branch deleted" };
  }
  if (!after.value || !isSafeSha(after.value)) return { handled: false, note: "unsupported commit hash" };

  const commitResult = normalizeCommits(payload.commits);
  if (!commitResult.valid) return { handled: false, note: "invalid push payload" };
  const rawCommits = Array.isArray(payload.commits) ? payload.commits : [];
  const headCommit = recordOf(payload.head_commit) ?? recordOf(rawCommits[rawCommits.length - 1]);
  const message = boundedString(headCommit?.message, MAX_MESSAGE_CHARS);
  const author = authorFrom(payload, headCommit);
  if (!message.valid || !author.valid) return { handled: false, note: "invalid push payload" };

  return {
    handled: true,
    push: {
      provider: event.provider,
      branch,
      sha: after.value.toLowerCase(),
      deleted: payload.deleted === true,
      commitMessage: message.value?.split(/\r?\n/, 1)[0]?.slice(0, 300) ?? null,
      author: author.author,
      commits: commitResult.commits,
    },
  };
}

export async function handlePushWebhook(
  token: string,
  headers: Headers,
  payload: unknown,
  rawBody: string
): Promise<PushWebhookResult> {
  if ((await maintenanceState()).active) throw maintenanceError();
  if (!token.startsWith(TOKEN_PREFIX) || token.length > 100) throw notFound("Unknown hook");

  const db = await getDb();
  const project = await db.select().from(schema.projects).where(eq(schema.projects.hookHash, sha256Hex(token))).get();
  if (!project) throw notFound("Unknown hook");

  const normalized = normalizePushPayload(headers, payload);
  if (!normalized.handled) return { handled: false, deployments: [], note: normalized.note };

  const push = normalized.push;
  const eventHash = sha256Hex(`push:${token}:${push.provider}:${rawBody}`);
  if (!(await claimDelivery(eventHash))) return { handled: false, deployments: [], note: "duplicate delivery" };

  try {
    if (!project.autoDeploy) return { handled: true, deployments: [] };
    // A production deploy would start an app its owner stopped, so a push does not.
    if (project.stoppedAt && push.branch === project.productionBranch) {
      return { handled: true, deployments: [], note: STOPPED_PUSH_NOTE };
    }

    const changed = changedPathsFromPush(push.commits);
    const rules = watchPathsOf(project);
    // Unknown change lists pass so a provider's truncated payload cannot suppress a required deployment.
    if (rules && changed && !anyPathWatched(rules, changed)) {
      return { handled: true, deployments: [], note: "skipped project with no watched path changes" };
    }

    const duplicate = await db
      .select({ id: schema.deployments.id })
      .from(schema.deployments)
      .where(and(
        eq(schema.deployments.projectId, project.id),
        eq(schema.deployments.branch, push.branch),
        eq(schema.deployments.commitSha, push.sha),
        inArray(schema.deployments.state, ["queued", "building", "deploying"])
      ))
      .get();
    if (duplicate) return { handled: true, deployments: [] };

    const deployment = await enqueueDeployment(project, {
      env: push.branch === project.productionBranch ? "production" : "preview",
      source: "webhook",
      branch: push.branch,
      commitSha: push.sha,
      commitMessage: push.commitMessage,
      author: push.author,
    });
    return { handled: true, deployments: [deployment.id] };
  } catch (error) {
    if (isUniqueViolation(error)) return { handled: true, deployments: [] };
    // Stopped after the project was read: the same answer as above.
    if (error instanceof HttpError && error.code === APP_STOPPED_CODE) return { handled: true, deployments: [], note: STOPPED_PUSH_NOTE };
    try {
      await releaseDelivery(eventHash);
    } catch {}
    if (error instanceof HttpError && error.code === "maintenance") throw error;
    throw error;
  }
}
