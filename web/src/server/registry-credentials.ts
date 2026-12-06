import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { audit } from "@/server/audit";
import { newId, open, seal } from "@/server/crypto";
import { getDb, schema, withLockRetry } from "@/server/db";
import { HttpError } from "@/server/http";
import { getProjectForUser } from "@/server/projects";

/**
 * Docker registry credentials for pulling prebuilt images. A project can store
 * one credential per registry host (ghcr.io, registry.example.com:5000,
 * docker.io, ...). The secret is sealed for its own row exactly like a project
 * variable and is never returned by anything: creating or replacing it answers
 * with the registry host and username only, and the deploy worker turns stored
 * credentials into a temporary Docker config for the Compose image pull.
 */

/** The most credentials one project can store. */
export const MAX_REGISTRY_CREDENTIALS = 10;

/**
 * A registry host: lowercase letters, digits, dots and hyphens, with an
 * optional port. No path, scheme, user info or whitespace: this value becomes
 * a key in the Docker config and must be a bare registry address.
 */
export const registryHostInput = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^[a-z0-9][a-z0-9._-]*(:\d{1,5})?$/, "Use a registry host such as ghcr.io or registry.example.com:5000.")
  .refine((r) => !r.includes(".."), "A registry host has no empty labels.")
  .refine((r) => {
    const port = r.includes(":") ? Number(r.slice(r.indexOf(":") + 1)) : null;
    return port === null || (port >= 1 && port <= 65_535);
  }, "The port must be between 1 and 65535.");

export const registryCredentialInput = z.object({
  registry: registryHostInput,
  username: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((u) => !/[\u0000-\u001f\u007f]/.test(u), "The username has no control characters."),
  secret: z.string().min(1, "Give the registry secret (password or access token).").max(4096),
});

function credentialContext(projectId: string, registry: string) {
  return `registry:${projectId}:${registry}`;
}

/**
 * The key Docker matches an image's registry against in a config.json `auths`
 * map. Docker Hub images are reached as index.docker.io under the hood, so a
 * credential saved for docker.io (or any of its aliases) gets Docker's own key.
 */
export function registryAuthKey(registry: string): string {
  const r = registry.trim().toLowerCase();
  if (r === "" || r === "docker.io" || r === "index.docker.io" || r === "registry-1.docker.io") {
    return "https://index.docker.io/v1/";
  }
  return r;
}

/** The Docker config Egg writes to the container for one deploy, with every credential's auth entry. */
export function registryDockerConfigJson(entries: Array<{ registry: string; username: string; secret: string }>): string {
  const auths: Record<string, { auth: string }> = {};
  for (const e of entries) {
    auths[registryAuthKey(e.registry)] = { auth: Buffer.from(`${e.username}:${e.secret}`, "utf8").toString("base64") };
  }
  return JSON.stringify({ auths });
}

/** Create or replace one credential. The secret is sealed and never returned. */
export async function setRegistryCredentialForUser(userId: string, projectId: string, raw: unknown) {
  const input = registryCredentialInput.parse(raw);
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  const valueEnc = seal(input.secret, credentialContext(project.id, input.registry));
  const now = new Date();
  await withLockRetry(() =>
    db.transaction(async (tx) => {
      // Only a genuinely new registry consumes a slot, like a new variable name does.
      const existing = await tx
        .select({ id: schema.projectRegistryCredentials.id })
        .from(schema.projectRegistryCredentials)
        .where(and(eq(schema.projectRegistryCredentials.projectId, project.id), eq(schema.projectRegistryCredentials.registry, input.registry)))
        .get();
      if (!existing) {
        const count = await tx
          .select({ n: sql<number>`count(*)` })
          .from(schema.projectRegistryCredentials)
          .where(eq(schema.projectRegistryCredentials.projectId, project.id))
          .get();
        if ((count?.n ?? 0) >= MAX_REGISTRY_CREDENTIALS) {
          throw new HttpError(400, `A project can have up to ${MAX_REGISTRY_CREDENTIALS} registry credentials.`, "limit");
        }
      }
      // One upsert: replacing a host's credential updates the row in place.
      await tx
        .insert(schema.projectRegistryCredentials)
        .values({
          id: newId(),
          projectId: project.id,
          registry: input.registry,
          username: input.username,
          secretEnc: valueEnc,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [schema.projectRegistryCredentials.projectId, schema.projectRegistryCredentials.registry],
          set: { username: input.username, secretEnc: valueEnc, updatedAt: now },
        });
    })
  );
  await audit(userId, "registry.set", project.id, { registry: input.registry });
  return { registry: input.registry, username: input.username, createdAt: now.toISOString(), updatedAt: now.toISOString() };
}

/** The project's credentials: registry host, username and timestamps. The secret never leaves the server. */
export async function listRegistryCredentialsForUser(userId: string, projectId: string) {
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  return db
    .select({
      registry: schema.projectRegistryCredentials.registry,
      username: schema.projectRegistryCredentials.username,
      createdAt: schema.projectRegistryCredentials.createdAt,
      updatedAt: schema.projectRegistryCredentials.updatedAt,
    })
    .from(schema.projectRegistryCredentials)
    .where(eq(schema.projectRegistryCredentials.projectId, project.id))
    .orderBy(schema.projectRegistryCredentials.registry);
}

/** Remove one credential. 404 when the project has none for that host. */
export async function deleteRegistryCredentialForUser(userId: string, projectId: string, rawRegistry: string) {
  const registry = registryHostInput.parse(rawRegistry);
  const project = await getProjectForUser(userId, projectId);
  const db = await getDb();
  const deleted = await db
    .delete(schema.projectRegistryCredentials)
    .where(and(eq(schema.projectRegistryCredentials.projectId, project.id), eq(schema.projectRegistryCredentials.registry, registry)))
    .returning({ id: schema.projectRegistryCredentials.id });
  if (deleted.length === 0) throw new HttpError(404, "No credential is stored for that registry.", "not_found");
  await audit(userId, "registry.delete", project.id, { registry });
  return { deleted: true };
}

/**
 * The deploy worker's view: every credential of the project, opened. A row that
 * cannot be decrypted (for example after an APP_SECRET rotation) is skipped with
 * a warning instead of failing the deploy, like the project's variables are.
 */
export async function registryCredentialsForDeploy(
  projectId: string
): Promise<Array<{ registry: string; username: string; secret: string }>> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(schema.projectRegistryCredentials)
    .where(eq(schema.projectRegistryCredentials.projectId, projectId))
    .orderBy(schema.projectRegistryCredentials.registry);
  return rows.flatMap((r) => {
    try {
      return [{ registry: r.registry, username: r.username, secret: open(r.secretEnc, credentialContext(projectId, r.registry)) }];
    } catch (err) {
      console.warn(
        `Skipping registry credential ${r.registry} for project ${projectId}: it cannot be decrypted with the current APP_SECRET.`,
        err instanceof Error ? err.message : err
      );
      return [];
    }
  });
}
