import { eq } from "drizzle-orm";
import { config } from "@/server/config";
import { open, randomToken, seal, sha256Hex } from "@/server/crypto";
import { getDb, schema } from "@/server/db";
import { claimDelivery, isSafeBranch, releaseDelivery } from "@/server/github/webhook";
import { HttpError, notFound } from "@/server/http";
import { maintenanceError, maintenanceState } from "@/server/maintenance";
import { getProjectForUser } from "@/server/projects";
import { verifyWebhook } from "@/server/providers";
import { queuePush, type NormalizedPush, type PushWebhookResult } from "@/server/providers/push-webhook";

/**
 * Bitbucket Cloud push webhooks. Each project has its own URL and secret: the URL names the
 * project, and the signature over the exact body proves who sent it. A delivery carries no list
 * of changed files, so watch paths cannot skip these pushes.
 */

const MAX_BRANCHES = 20;
const MAX_MESSAGE_CHARS = 300;
const MAX_AUTHOR_CHARS = 200;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

type Push = Pick<NormalizedPush, "branch" | "sha" | "commitMessage" | "author" | "commits">;

const secretContext = (projectId: string) => `provider-webhook:${projectId}`;

export function bitbucketWebhookUrl(projectId: string): string {
  return `${config().APP_URL.replace(/\/$/, "")}/api/hooks/bitbucket/${projectId}`;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value ? value.slice(0, max) : null;
}

/** The branch updates in one `repo:push` delivery. Tags and deleted branches start nothing. */
export function bitbucketPushes(payload: unknown): Push[] {
  const body = record(payload);
  const changes = record(body.push).changes;
  if (!Array.isArray(changes)) return [];
  const actor = text(record(body.actor).display_name, MAX_AUTHOR_CHARS);
  const pushes = new Map<string, Push>();
  for (const change of changes) {
    const head = record(record(change).new);
    const target = record(head.target);
    const { name: branch } = head;
    const { hash: sha } = target;
    if (head.type !== "branch" || !isSafeBranch(branch) || /[<>]/.test(branch) || typeof sha !== "string" || !COMMIT.test(sha)) continue;
    pushes.set(branch, {
      branch,
      sha: sha.toLowerCase(),
      commitMessage: text(target.message, 10_000)?.split(/\r?\n/, 1)[0]?.slice(0, MAX_MESSAGE_CHARS) || null,
      author: text(record(record(target.author).user).display_name, MAX_AUTHOR_CHARS) ?? actor,
      commits: undefined,
    });
  }
  return [...pushes.values()];
}

export async function handleBitbucketWebhook(projectId: string, headers: Headers, rawBody: string): Promise<PushWebhookResult> {
  if ((await maintenanceState()).active) throw maintenanceError();
  const db = await getDb();
  const project = projectId.length <= 64
    ? await db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get()
    : undefined;
  if (!project || project.sourceProvider !== "bitbucket" || !project.providerWebhookSecretEnc) throw notFound("Unknown hook");

  const secret = open(project.providerWebhookSecretEnc, secretContext(project.id));
  if (!verifyWebhook("bitbucket", rawBody, Object.fromEntries(headers), secret)) {
    throw new HttpError(401, "Invalid webhook signature.", "bad_signature");
  }
  if (headers.get("x-event-key") !== "repo:push") return { handled: false, deployments: [], note: "ignored non-push event" };

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw new HttpError(400, "Request body must be JSON", "bad_json");
  }
  const repository = record(record(payload).repository).full_name;
  if (typeof repository !== "string" || repository.toLowerCase() !== project.repoFullName?.toLowerCase()) {
    return { handled: false, deployments: [], note: "push is for a different repository" };
  }
  // The production branch goes first, so a push of many branches never drops it.
  const pushes = bitbucketPushes(payload)
    .sort((a, b) => Number(b.branch === project.productionBranch) - Number(a.branch === project.productionBranch))
    .slice(0, MAX_BRANCHES);
  if (!pushes.length) return { handled: false, deployments: [], note: "no branch was updated" };

  const eventHash = sha256Hex(`bitbucket:${project.id}:${rawBody}`);
  if (!(await claimDelivery(eventHash))) return { handled: false, deployments: [], note: "duplicate delivery" };

  const deployments: string[] = [];
  const notes = new Set<string>();
  try {
    for (const push of pushes) {
      try {
        const { deployment, note } = await queuePush(project, push);
        if (deployment) deployments.push(deployment);
        if (note) notes.add(note);
      } catch (error) {
        // One branch can be refused on its own (a Compose project has no previews) without failing the rest.
        if (!(error instanceof HttpError && error.status === 400)) throw error;
        notes.add(error.message);
      }
    }
  } catch (error) {
    try {
      await releaseDelivery(eventHash);
    } catch {}
    throw error;
  }
  return { handled: true, deployments, ...(notes.size ? { note: [...notes].join("; ") } : {}) };
}

/** The signed-in owner's project, if it deploys from a Bitbucket repository. */
async function bitbucketProject(userId: string, projectId: string) {
  const project = await getProjectForUser(userId, projectId);
  if (project.sourceProvider !== "bitbucket" || project.deploymentMode === "image" || !project.repoFullName) {
    throw new HttpError(400, "This webhook is for projects that deploy from Bitbucket.", "validation");
  }
  return project;
}

/** Make or replace the secret. It is returned once, to be pasted into Bitbucket. */
export async function createBitbucketWebhook(userId: string, projectId: string) {
  const project = await bitbucketProject(userId, projectId);
  const secret = randomToken(32);
  const db = await getDb();
  // The secret and its audit line land together or not at all.
  await db.transaction(async (tx) => {
    await tx
      .update(schema.projects)
      .set({
        providerWebhookSecretEnc: seal(secret, secretContext(project.id)),
        // Setting the webhook up turns push deploys on. Replacing the secret keeps the current choice.
        ...(project.providerWebhookSecretEnc ? {} : { autoDeploy: true }),
        updatedAt: new Date(),
      })
      .where(eq(schema.projects.id, project.id));
    await tx.insert(schema.auditLog).values({ userId, action: "push_webhook.create", target: project.id, at: new Date() });
  });
  return { url: bitbucketWebhookUrl(project.id), secret };
}

export async function removeBitbucketWebhook(userId: string, projectId: string) {
  const project = await bitbucketProject(userId, projectId);
  const db = await getDb();
  await db.transaction(async (tx) => {
    await tx
      .update(schema.projects)
      .set({ providerWebhookSecretEnc: null, autoDeploy: false, updatedAt: new Date() })
      .where(eq(schema.projects.id, project.id));
    await tx.insert(schema.auditLog).values({ userId, action: "push_webhook.remove", target: project.id, at: new Date() });
  });
}
