import { authed, handle, ok } from "@/server/http";
import { enforceRateLimit } from "@/server/rate-limit";
import { cancelScheduledJobRun } from "@/server/scheduled-jobs";

type Ctx = { params: Promise<{ id: string; jobId: string; runId: string }> };

export const POST = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  enforceRateLimit("sshCall", user.id);
  enforceRateLimit("sshSession", user.id);
  const { id, jobId, runId } = await params;
  return ok({ run: await cancelScheduledJobRun(user.id, id, jobId, runId) });
});
