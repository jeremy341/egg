import { readTextLimited } from "@/server/body-limit";
import { handle, HttpError, ok } from "@/server/http";
import { handlePushWebhook } from "@/server/providers/push-webhook";

type Ctx = { params: Promise<{ token: string }> };

const MAX_BODY_BYTES = 1024 * 1024;

export const POST = handle<Ctx>(
  async (req, { params }) => {
    const { token } = await params;
    const text = await readTextLimited(req, MAX_BODY_BYTES);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new HttpError(400, "Request body must be JSON", "bad_json");
    }
    const result = await handlePushWebhook(token, req.headers, payload, text);
    return ok(result, 202);
  },
  { skipOriginCheck: true }
);
