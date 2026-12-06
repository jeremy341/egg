import { authed, handle, ok } from "@/server/http";
import { enforceRateLimit } from "@/server/rate-limit";
import { runJob } from "@/server/scheduled-jobs";

type Ctx = { params: Promise<{ id: string; jobId: string }> };

/** Start the saved systemd service once; the response carries its real invocation id when available. */
export const POST = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  // Starting a job runs a script over SSH, so it shares the slow-call bucket.
  enforceRateLimit("sshCall", user.id);
  enforceRateLimit("sshSession", user.id);
  const { id, jobId } = await params;
  const run = await runJob(user.id, id, jobId);
  return ok({ ok: true, ...run }, 202);
});
