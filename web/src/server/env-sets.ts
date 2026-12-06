import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { open } from "@/server/crypto";
import { getDb, schema } from "@/server/db";
import { notFound } from "@/server/http";
import { envInput } from "@/server/projects";
import {
  createEnvironmentSet,
  deleteEnvironmentSet,
  deleteSharedEnvironmentVariables,
  ENVIRONMENT_SET_LIMIT,
  environmentSetInput,
  listEnvironmentSets,
  listSharedEnvironmentVariables,
  mergeSharedEnvironmentVariables,
  SHARED_ENV_VAR_LIMIT,
  updateEnvironmentSet,
} from "@/server/shared-environments";

/** Compatibility API over the existing shared-environment implementation. */
export const ENV_SET_VAR_LIMIT = SHARED_ENV_VAR_LIMIT;
export const ENV_SET_LIMIT = ENVIRONMENT_SET_LIMIT;
export const envSetName = environmentSetInput.shape.name;

export const createEnvSetInput = z.object({
  name: envSetName,
  default: z.boolean().optional(),
});

export const updateEnvSetInput = z
  .object({
    name: envSetName.optional(),
    default: z.boolean().optional(),
  })
  .refine((value) => value.name !== undefined || value.default !== undefined, {
    message: "Send at least one field to change.",
  });

export const envSetVarInput = z.object({
  key: envInput.shape.key,
  value: envInput.shape.value,
  target: envInput.shape.target,
});

export type EnvSetTarget = "all" | "production" | "preview";
export type EnvSetName = {
  id: string;
  name: string;
  isDefault: boolean;
  env: { key: string; target: EnvSetTarget }[];
};
export type SharedEnvValue = { key: string; target: EnvSetTarget; value: string };

/** Names and targets only; the shared-environment service keeps values write-only. */
export async function listEnvSets(userId: string): Promise<EnvSetName[]> {
  const sets = await listEnvironmentSets(userId);
  return Promise.all(
    sets.map(async (set) => ({
      ...set,
      env: (await listSharedEnvironmentVariables(userId, set.id)).map(({ key, target }) => ({ key, target })),
    }))
  );
}

export async function listEnvSetVars(userId: string, setId: string) {
  return (await listSharedEnvironmentVariables(userId, setId)).map(({ key, target }) => ({ key, target }));
}

export async function createEnvSet(userId: string, raw: unknown): Promise<EnvSetName> {
  const input = createEnvSetInput.parse(raw);
  const set = await createEnvironmentSet(userId, { name: input.name }, { isDefault: input.default });
  return { ...set, env: [] };
}

export async function updateEnvSet(userId: string, setId: string, changes: { name?: string; default?: boolean }) {
  const input = updateEnvSetInput.parse(changes);
  const set = await updateEnvironmentSet(userId, setId, {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.default !== undefined ? { isDefault: input.default } : {}),
  });
  const env = await listSharedEnvironmentVariables(userId, setId);
  return { ...set, env: env.map(({ key, target }) => ({ key, target })) };
}

export async function deleteEnvSet(userId: string, setId: string, confirmName: string) {
  return deleteEnvironmentSet(userId, setId, confirmName);
}

export async function setEnvSetVar(userId: string, setId: string, raw: unknown) {
  const input = envSetVarInput.parse(raw);
  return mergeSharedEnvironmentVariables(userId, setId, [input]);
}

export async function deleteEnvSetVar(userId: string, setId: string, key: string, target?: EnvSetTarget) {
  const set = (await listEnvironmentSets(userId)).find((candidate) => candidate.id === setId);
  if (!set) throw notFound("Environment not found");
  return deleteSharedEnvironmentVariables(userId, setId, set.name, {
    keys: [key],
    ...(target !== undefined ? { target } : {}),
  });
}

/** The owner's default shared values, decrypted with the same context deploys use. */
export async function defaultEnvSetValuesForProject(projectId: string): Promise<SharedEnvValue[]> {
  const db = await getDb();
  const rows = await db
    .select({
      setId: schema.sharedEnvSets.id,
      key: schema.sharedEnvVars.key,
      target: schema.sharedEnvVars.target,
      valueEnc: schema.sharedEnvVars.valueEnc,
    })
    .from(schema.projects)
    .innerJoin(schema.sharedEnvSets, eq(schema.sharedEnvSets.userId, schema.projects.userId))
    .innerJoin(schema.sharedEnvVars, eq(schema.sharedEnvVars.setId, schema.sharedEnvSets.id))
    .where(and(eq(schema.projects.id, projectId), eq(schema.sharedEnvSets.isDefault, true)));

  return rows.flatMap((row) => {
    try {
      return [{ key: row.key, target: row.target, value: open(row.valueEnc, `shared-env:${row.setId}:${row.key}:${row.target}`) }];
    } catch (error) {
      console.warn(
        `Skipping shared variable ${row.key} of set ${row.setId}: it cannot be decrypted with the current APP_SECRET.`,
        error instanceof Error ? error.message : error
      );
      return [];
    }
  });
}
