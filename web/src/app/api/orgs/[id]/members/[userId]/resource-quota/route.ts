import { z } from "zod";
import { authed, handle, ok, readJson } from "@/server/http";
import { readMemberBudget, setMemberBudget } from "@/server/member-quotas";

type Ctx = { params: Promise<{ id: string; userId: string }> };

/** A member's budget and what their projects reserve. Members read their own; owners and admins read anyone's. */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id, userId } = await params;
  return ok(await readMemberBudget(user.id, id, userId));
});

/** Set or clear the budget (null clears a field). Owners and admins. */
export const PUT = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id, userId } = await params;
  const body = await readJson(req, z.object({ cpuCores: z.number().nullable().optional(), memoryLimitMb: z.number().nullable().optional() }));
  return ok(await setMemberBudget(user.id, id, userId, body));
});
