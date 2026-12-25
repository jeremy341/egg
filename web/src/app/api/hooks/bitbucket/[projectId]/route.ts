import { readTextLimited } from "@/server/body-limit";
import { handle, ok } from "@/server/http";
import { handleBitbucketWebhook } from "@/server/providers/bitbucket-webhook";

type Ctx = { params: Promise<{ projectId: string }> };

const MAX_BODY_BYTES = 1024 * 1024;

export const POST = handle<Ctx>(
  async (req, { params }) => {
    const { projectId } = await params;
    // Read as text: the signature covers the exact bytes, so it is checked before any parsing.
    const text = await readTextLimited(req, MAX_BODY_BYTES);
    return ok(await handleBitbucketWebhook(projectId, req.headers, text), 202);
  },
  { skipOriginCheck: true }
);
