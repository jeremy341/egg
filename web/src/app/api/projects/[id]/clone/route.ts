import { authed, handle, ok } from "@/server/http";
import { getBuildSettings, getCloneSettings, listCloneSources } from "@/server/projects";

type Ctx = { params: Promise<{ id: string }> };

/** Only build/run settings copy; variables, secrets, hooks, URLs, ports, and repository settings stay out. */
export const GET = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id } = await params;
  const from = req.nextUrl.searchParams.get("from");
  if (from) return ok({ settings: await getCloneSettings(user.id, id, from) });
  const [current, sources] = await Promise.all([
    getBuildSettings(user.id, id),
    listCloneSources(user.id, id),
  ]);
  return ok({ current, sources });
});
