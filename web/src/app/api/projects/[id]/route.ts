import { readJsonLimited } from "@/server/body-limit";
import { authed, handle, ok } from "@/server/http";
import { deleteProject } from "@/server/project-delete";
import { getProjectAtLevel, updateProject, projectResponse } from "@/server/projects";

type Ctx = { params: Promise<{ id: string }> };

export const GET = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id } = await params;
  return ok({ project: projectResponse(await getProjectAtLevel(user.id, id, "view")) });
});

export const PATCH = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id } = await params;
  const body = await readJsonLimited(req, { fallback: {} });
  return ok({ project: projectResponse(await updateProject(user.id, id, body)) });
});

/** `remote=1` removes the service and releases; `data=1` also removes shared data. */
export const DELETE = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id } = await params;
  const q = req.nextUrl.searchParams;
  await deleteProject(user.id, id, { remote: q.get("remote") === "1", deleteData: q.get("data") === "1" });
  return ok({ ok: true });
});
