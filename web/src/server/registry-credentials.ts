import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { audit } from "@/server/audit";
import { newId, open, seal } from "@/server/crypto";
import { getDb, schema, withLockRetry } from "@/server/db";
import { assertOrgRole } from "@/server/organizations";
import { HttpError, notFound } from "@/server/http";
import { getProjectForUser } from "@/server/projects";

/** Store one sealed pull credential per registry host. Return only host and username; deployment writes
 * the secret to a temporary Docker config. */

/** The most credentials one project can store. */
export const MAX_REGISTRY_CREDENTIALS = 10;

/** A bare registry host used as a Docker config key; reject schemes, paths, credentials, and whitespace. */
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

/** Map Docker Hub aliases to the `index.docker.io` auth key Docker uses internally. */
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

/** Open a project's own logins for image pulls; undecryptable rows are skipped with a warning. */
async function ownCredentialsForDeploy(projectId: string): Promise<Array<{ registry: string; username: string; secret: string }>> {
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

/** The logins a deploy of this project pulls with: its own, plus its organization's for every other
 * registry. A project's own login for a registry always wins. The organization is read from the project
 * now, so a project moved out of an organization stops using its logins at its next deploy, and one moved
 * in starts. */
export async function registryCredentialsForDeploy(
  projectId: string
): Promise<Array<{ registry: string; username: string; secret: string }>> {
  const own = await ownCredentialsForDeploy(projectId);
  const db = await getDb();
  const project = await db
    .select({ orgId: schema.projects.orgId })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId))
    .get();
  if (!project?.orgId) return own;
  const shared = await orgRegistryCredentialsForDeploy(project.orgId);
  const taken = new Set(own.map((c) => registryAuthKey(c.registry)));
  return [...own, ...shared.filter((c) => !taken.has(registryAuthKey(c.registry)))];
}

// ----------------------------------------------------------------- organization logins

/** The most logins one organization can store. */
export const MAX_ORG_REGISTRY_CREDENTIALS = 20;

function orgCredentialContext(orgId: string, registry: string) {
  return `org-registry:${orgId}:${registry}`;
}

/** Create or replace an organization's login for one registry. Owners and admins only. The secret is sealed. */
export async function setOrgRegistryCredential(actorId: string, orgId: string, raw: unknown) {
  const input = registryCredentialInput.parse(raw);
  await assertOrgRole(actorId, orgId, "admin");
  const db = await getDb();
  const valueEnc = seal(input.secret, orgCredentialContext(orgId, input.registry));
  const now = new Date();
  await withLockRetry(() =>
    db.transaction(async (tx) => {
      const existing = await tx
        .select({ id: schema.orgRegistryCredentials.id })
        .from(schema.orgRegistryCredentials)
        .where(and(eq(schema.orgRegistryCredentials.orgId, orgId), eq(schema.orgRegistryCredentials.registry, input.registry)))
        .get();
      if (!existing) {
        const count = await tx
          .select({ n: sql<number>`count(*)` })
          .from(schema.orgRegistryCredentials)
          .where(eq(schema.orgRegistryCredentials.orgId, orgId))
          .get();
        if ((count?.n ?? 0) >= MAX_ORG_REGISTRY_CREDENTIALS) {
          throw new HttpError(400, `An organization can have up to ${MAX_ORG_REGISTRY_CREDENTIALS} registry logins.`, "limit");
        }
      }
      await tx
        .insert(schema.orgRegistryCredentials)
        .values({ id: newId(), orgId, registry: input.registry, username: input.username, secretEnc: valueEnc, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: [schema.orgRegistryCredentials.orgId, schema.orgRegistryCredentials.registry],
          set: { username: input.username, secretEnc: valueEnc, updatedAt: now },
        });
    })
  );
  await audit(actorId, "org.registry.set", orgId, { registry: input.registry }, { level: "organization", orgId });
  return { registry: input.registry, username: input.username, createdAt: now.toISOString(), updatedAt: now.toISOString() };
}

/** The organization's logins: registry, username and timestamps. Owners and admins only. */
export async function listOrgRegistryCredentials(actorId: string, orgId: string) {
  await assertOrgRole(actorId, orgId, "admin");
  const db = await getDb();
  return db
    .select({
      registry: schema.orgRegistryCredentials.registry,
      username: schema.orgRegistryCredentials.username,
      createdAt: schema.orgRegistryCredentials.createdAt,
      updatedAt: schema.orgRegistryCredentials.updatedAt,
    })
    .from(schema.orgRegistryCredentials)
    .where(eq(schema.orgRegistryCredentials.orgId, orgId))
    .orderBy(schema.orgRegistryCredentials.registry);
}

/** Remove one organization login. Owners and admins only; 404 when none is stored for that registry. */
export async function deleteOrgRegistryCredential(actorId: string, orgId: string, rawRegistry: string) {
  const registry = registryHostInput.parse(rawRegistry);
  await assertOrgRole(actorId, orgId, "admin");
  const db = await getDb();
  const deleted = await db
    .delete(schema.orgRegistryCredentials)
    .where(and(eq(schema.orgRegistryCredentials.orgId, orgId), eq(schema.orgRegistryCredentials.registry, registry)))
    .returning({ id: schema.orgRegistryCredentials.id });
  if (deleted.length === 0) throw notFound("No registry login is stored for that registry.");
  await audit(actorId, "org.registry.delete", orgId, { registry }, { level: "organization", orgId });
  return { deleted: true };
}

/** Open an organization's logins for a deploy of one of its projects; undecryptable rows are skipped. */
export async function orgRegistryCredentialsForDeploy(
  orgId: string
): Promise<Array<{ registry: string; username: string; secret: string }>> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(schema.orgRegistryCredentials)
    .where(eq(schema.orgRegistryCredentials.orgId, orgId))
    .orderBy(schema.orgRegistryCredentials.registry);
  return rows.flatMap((r) => {
    try {
      return [{ registry: r.registry, username: r.username, secret: open(r.secretEnc, orgCredentialContext(orgId, r.registry)) }];
    } catch (err) {
      console.warn(
        `Skipping organization registry login ${r.registry}: it cannot be decrypted with the current APP_SECRET.`,
        err instanceof Error ? err.message : err
      );
      return [];
    }
  });
}
