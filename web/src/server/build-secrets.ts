import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { audit } from "@/server/audit";
import { newId, open, seal } from "@/server/crypto";
import { getDb, schema, withLockRetry } from "@/server/db";
import { BUILD_SECRET_ENV_PREFIX, BUILD_SECRET_NAME } from "@/server/deploy/docker-target";
import { HttpError, notFound } from "@/server/http";
import { getProjectForUser } from "@/server/projects";

/**
 * Build-only secrets for Dockerfile projects. They reach the build as BuildKit `--secret` and are
 * never build args, image layers or runtime environment variables. Production deploys receive them;
 * preview deploys never do. Values are sealed and no function here returns one, except the one that
 * feeds a production build.
 */

/** The most build secrets one project can store. */
export const MAX_BUILD_SECRETS = 20;

export const buildSecretNameInput = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(BUILD_SECRET_NAME, "Use letters, digits and underscores, not starting with a digit.");

export const buildSecretValueInput = z
  .string()
  .min(1, "Give the secret value.")
  .max(10_000)
  .refine((v) => !/\u0000/.test(v), "The value cannot contain a NUL character.");

function secretContext(projectId: string, name: string) {
  return `build-secret:${projectId}:${name}`;
}

/** Create or replace one build secret. Returns the name and timestamps only. */
export async function setBuildSecretForUser(userId: string, projectId: string, rawName: unknown, rawValue: unknown) {
  const name = buildSecretNameInput.parse(rawName);
  const value = buildSecretValueInput.parse(rawValue);
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  const valueEnc = seal(value, secretContext(project.id, name));
  const now = new Date();
  await withLockRetry(() =>
    db.transaction(async (tx) => {
      // Only a genuinely new name consumes one of the slots.
      const existing = await tx
        .select({ id: schema.projectBuildSecrets.id })
        .from(schema.projectBuildSecrets)
        .where(and(eq(schema.projectBuildSecrets.projectId, project.id), eq(schema.projectBuildSecrets.name, name)))
        .get();
      if (!existing) {
        const count = await tx
          .select({ n: sql<number>`count(*)` })
          .from(schema.projectBuildSecrets)
          .where(eq(schema.projectBuildSecrets.projectId, project.id))
          .get();
        if ((count?.n ?? 0) >= MAX_BUILD_SECRETS) {
          throw new HttpError(400, `A project can have up to ${MAX_BUILD_SECRETS} build secrets.`, "limit");
        }
      }
      await tx
        .insert(schema.projectBuildSecrets)
        .values({ id: newId(), projectId: project.id, name, valueEnc, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: [schema.projectBuildSecrets.projectId, schema.projectBuildSecrets.name],
          set: { valueEnc, updatedAt: now },
        });
    })
  );
  await audit(userId, "build_secret.set", project.id, { name });
  return { name, createdAt: now.toISOString(), updatedAt: now.toISOString() };
}

/** The project's build secret names and timestamps. Values are never listed. */
export async function listBuildSecretsForUser(userId: string, projectId: string) {
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  return db
    .select({
      name: schema.projectBuildSecrets.name,
      createdAt: schema.projectBuildSecrets.createdAt,
      updatedAt: schema.projectBuildSecrets.updatedAt,
    })
    .from(schema.projectBuildSecrets)
    .where(eq(schema.projectBuildSecrets.projectId, project.id))
    .orderBy(schema.projectBuildSecrets.name);
}

/** Remove one build secret. 404 when the project has none by that name. */
export async function deleteBuildSecretForUser(userId: string, projectId: string, rawName: string) {
  const name = buildSecretNameInput.parse(rawName);
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  const deleted = await db
    .delete(schema.projectBuildSecrets)
    .where(and(eq(schema.projectBuildSecrets.projectId, project.id), eq(schema.projectBuildSecrets.name, name)))
    .returning({ id: schema.projectBuildSecrets.id });
  if (deleted.length === 0) throw notFound("No build secret has that name.");
  await audit(userId, "build_secret.delete", project.id, { name });
  return { deleted: true, name };
}

/** The secrets a production Dockerfile build receives, opened for this build only. An undecryptable
 * value is skipped with a warning, so the build fails at the Dockerfile rather than with a wrong value. */
export async function buildSecretsForDeploy(projectId: string): Promise<Array<{ name: string; value: string }>> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(schema.projectBuildSecrets)
    .where(eq(schema.projectBuildSecrets.projectId, projectId))
    .orderBy(schema.projectBuildSecrets.name);
  return rows.flatMap((r) => {
    try {
      return [{ name: r.name, value: open(r.valueEnc, secretContext(projectId, r.name)) }];
    } catch (err) {
      console.warn(
        `Skipping build secret ${r.name} for project ${projectId}: it cannot be decrypted with the current APP_SECRET.`,
        err instanceof Error ? err.message : err
      );
      return [];
    }
  });
}

/** Whether a deploy of this kind receives build secrets at all. Only a production build of a Dockerfile
 * project does: a preview build, which may come from an untrusted pull request, never does. */
export function receivesBuildSecrets(deploymentMode: string | null | undefined, env: string): boolean {
  return deploymentMode === "dockerfile" && env === "production";
}

/** The build environment entries for build secrets: `EGG_BUILD_SECRET_<NAME>` holds each value. Only the
 * build's private env file carries them; they are never merged into the runtime environment. */
export function buildSecretEnv(secrets: Array<{ name: string; value: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of secrets) out[`${BUILD_SECRET_ENV_PREFIX}${s.name}`] = s.value;
  return out;
}
