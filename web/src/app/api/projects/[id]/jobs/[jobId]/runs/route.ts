import { authed, handle, ok } from "@/server/http";
import { enforceRateLimit } from "@/server/rate-limit";
import { fetchJobRunHistory } from "@/server/scheduled-jobs";

type Ctx = { params: Promise<{ id: string; jobId: string }> };

export const GET = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  enforceRateLimit("sshCall", user.id);
  enforceRateLimit("sshSession", user.id);
  const { id, jobId } = await params;
  return ok(await fetchJobRunHistory(user.id, id, jobId));
});
