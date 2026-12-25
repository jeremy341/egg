import { assertRepoAccess } from "@/server/github/access";
import { GithubError } from "@/server/github/app";
import { authed, handle, HttpError, ok } from "@/server/http";
import { getProjectAtLevel } from "@/server/projects";
import { detectRoot, repoFromProject } from "@/server/root-detect";

type Ctx = { params: Promise<{ id: string }> };

/** What is in `?root=<folder>` of the project's repository, read from GitHub. */
export const GET = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id } = await params;
  const project = await getProjectAtLevel(user.id, id, "view");
  const root = req.nextUrl.searchParams.get("root") ?? project.rootDir;
  const repo = repoFromProject(project);
  if (project.installationId && repo) {
    try {
      await assertRepoAccess(user.id, project.installationId, repo);
    } catch (err) {
      if (err instanceof GithubError) throw new HttpError(err.status === 403 ? 403 : 502, err.message, "github");
      throw err;
    }
  }
  return ok({ detection: await detectRoot(project, root) });
});
