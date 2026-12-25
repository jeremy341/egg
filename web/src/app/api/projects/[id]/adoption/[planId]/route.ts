import { authed, handle, ok } from "@/server/http";
import { importPlanStatus } from "@/server/import-setup";
type Ctx = { params: Promise<{ id: string; planId: string }> };
/** Where an import stands. The screen reads it when the answer to the confirm request was lost or was an error. */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id, planId } = await params;
  const res = ok({ plan: await importPlanStatus(user.id, id, planId) });
  res.headers.set("Cache-Control", "no-store");
  return res;
});
