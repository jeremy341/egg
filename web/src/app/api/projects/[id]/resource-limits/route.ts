import { z } from "zod";
import { authed, handle, HttpError, ok, readJson } from "@/server/http";
import { readMemberBudget } from "@/server/member-quotas";
import { projectResourceLimitsStateFor, setProjectResourceLimits } from "@/server/project-limits";
import { getProjectForUser } from "@/server/projects";

type Ctx = { params: Promise<{ id: string }> };

/** The saved limits and, for a project in an organization, its owner's budget there. */
async function stateFor(userId: string, projectId: string) {
  const project = await getProjectForUser(userId, projectId);
  return {
    limits: await projectResourceLimitsStateFor(projectId),
    budget: project.orgId ? await readMemberBudget(userId, project.orgId, userId) : null,
  };
}

/** The dashboard's form of the v1 resource-limits endpoints: the same owner check and the same write. */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id } = await params;
  return ok(await stateFor(user.id, id));
});

/** Omitted fields keep their value; null clears one. */
export const PUT = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id } = await params;
  await getProjectForUser(user.id, id);
  const body = await readJson(req, z.object({ cpuCores: z.number().nullable().optional(), memoryLimitMb: z.number().nullable().optional() }));
  if (body.cpuCores === undefined && body.memoryLimitMb === undefined) {
    throw new HttpError(400, "Send at least one resource limit to change.", "validation");
  }
  await setProjectResourceLimits(user.id, id, body);
  return ok(await stateFor(user.id, id));
});
