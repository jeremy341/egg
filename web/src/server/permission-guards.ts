import { assertAllowed, getPermissions, type ContainerPermission } from "@/server/permissions";
import { getProjectForUser } from "@/server/projects";

/** Check ownership before the switch so foreign projects stay hidden and refused requests never reach SSH. */

export async function requireProjectFeature(userId: string, projectId: string, feature: ContainerPermission) {
  const project = await getProjectForUser(userId, projectId);
  assertAllowed(await getPermissions(userId, project.serverId), feature);
  return project;
}

export async function requireServerFeature(userId: string, serverId: string, feature: ContainerPermission) {
  assertAllowed(await getPermissions(userId, serverId), feature);
}
