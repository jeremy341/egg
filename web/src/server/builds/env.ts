import { eq } from "drizzle-orm";
import { getDb, schema } from "@/server/db";
import { envForDeployment } from "@/server/deploy/pipeline";
import { HttpError } from "@/server/http";
import { resolveProjectReferences } from "@/server/project-references";

/**
 * The variables a GitHub build is given: the same ones a deploy of that environment would run with
 * (names Egg reserves are left out). The values are never written to a log. Project references
 * resolve the way a deploy resolves them, so a build never sees a `${project:<id>}` token.
 */
export async function readBuildEnv(projectId: string, env: "production" | "preview"): Promise<Record<string, string>> {
  const values = await envForDeployment(projectId, env);
  const db = await getDb();
  const project = await db
    .select({ id: schema.projects.id, userId: schema.projects.userId, serverId: schema.projects.serverId, deploymentMode: schema.projects.deploymentMode })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId))
    .get();
  if (!project) return values;
  const references = await resolveProjectReferences(project, values, env);
  if (references.problems.length > 0) throw new HttpError(400, references.problems.join(" "), "validation");
  return references.env;
}
