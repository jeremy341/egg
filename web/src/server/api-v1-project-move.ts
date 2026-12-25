import { z } from "zod";
import { endpoint, projectIdInput, type Endpoint } from "@/server/api-v1-kit";
import { confirmProjectMove, listMoveDestinations, previewProjectMove } from "@/server/project-move";

const orgId = z.string().min(1).max(64).nullable().describe("Organization id, or null for personal ownership.");
const level = z.enum(["admin", "edit", "view", "none"]);
const destination = z.object({ orgId, name: z.string() });
const accessChange = z.object({
  userId: z.string(), name: z.string(), before: level, after: level, via: z.enum(["org", "project"]),
});
const digest = z.string().regex(/^[0-9a-f]{64}$/).describe("The digest returned by preview_project_move.");

export const PROJECT_MOVE_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "list_project_move_destinations",
    method: "GET",
    path: "/projects/{projectId}/move",
    scope: "projects:read",
    bucket: "read",
    tag: "Projects",
    summary: "List eligible project move destinations",
    description: "Show the current destination and where you can move the project. Egg checks your authority to move it out of its current location.",
    pathParams: { projectId: projectIdInput },
    response: z.object({ current: destination, destinations: z.array(destination) }),
    errors: [400, 404],
    run: (p, { projectId }) => listMoveDestinations(p.userId, projectId),
  }),
  endpoint({
    id: "preview_project_move",
    method: "POST",
    path: "/projects/{projectId}/move/preview",
    scope: "projects:write",
    bucket: "write",
    tag: "Projects",
    summary: "Preview access changes from a project move",
    description: "Review who gains or loses access before moving a project. Pass the returned digest and the same destination to move_project after reviewing the changes.",
    pathParams: { projectId: projectIdInput },
    body: { toOrgId: orgId },
    response: z.object({ preview: z.object({
      projectId: z.string(), fromOrgId: orgId, toOrgId: orgId, digest,
      losing: z.array(accessChange), gaining: z.array(accessChange), removedRoles: z.array(z.string()),
      backups: z.array(z.object({ id: z.string(), name: z.string() })),
    }) }),
    errors: [400, 404, 409],
    run: async (p, { projectId, toOrgId }) => ({ preview: await previewProjectMove(p.userId, projectId, toOrgId) }),
  }),
  endpoint({
    id: "move_project",
    method: "POST",
    path: "/projects/{projectId}/move",
    scope: "projects:write",
    bucket: "write",
    tag: "Projects",
    summary: "Confirm a previewed project move",
    description: "Move the project using the digest and destination from preview_project_move. A move can revoke access or delete project roles. Egg recomputes the preview and rejects a stale digest with 409.",
    pathParams: { projectId: projectIdInput },
    body: { toOrgId: orgId, digest },
    response: z.object({ move: z.object({ fromOrgId: orgId, toOrgId: orgId, actorAccess: level }) }),
    errors: [400, 404, 409],
    destructive: true,
    run: async (p, { projectId, toOrgId, digest }) => ({ move: await confirmProjectMove(p.userId, projectId, toOrgId, digest) }),
  }),
];
