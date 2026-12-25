import { authed, handle, ok } from "@/server/http";
import { createBitbucketWebhook, removeBitbucketWebhook } from "@/server/providers/bitbucket-webhook";

type Ctx = { params: Promise<{ id: string }> };

/** Set up, or replace the secret of, the push webhook. The secret is returned once. */
export const POST = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id } = await params;
  return ok(await createBitbucketWebhook(user.id, id), 201);
});

export const DELETE = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id } = await params;
  await removeBitbucketWebhook(user.id, id);
  return ok({ ok: true });
});
