import { authed, handle, ok } from "@/server/http";
import { readJsonLimited } from "@/server/body-limit";
import { planImport } from "@/server/adoption-import";
import { findRunningApp } from "@/server/import-setup";
type Ctx = { params: Promise<{ id: string }> };
/** Read only: services on the container that already run this project's repository. */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id } = await params;
  const res = ok({ app: await findRunningApp(user.id, id) });
  res.headers.set("Cache-Control", "no-store");
  return res;
});
export const POST = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id } = await params;
  const res = ok({ plan: await planImport(user.id, id, await readJsonLimited(req)) }, 201);
  res.headers.set("Cache-Control", "no-store");
  return res;
});
