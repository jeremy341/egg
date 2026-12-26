import { readObjectBody, webhookRoute } from "@/server/webhooks-http";
import { deleteWebhook, getWebhook, listDeliveries, updateWebhook } from "@/server/webhooks";
import { notFound } from "@/server/http";
import { tokenAllowsProject } from "@/server/api-tokens";
import { channelFor } from "@/server/api-v1-notifications";

const need = (id: string | undefined) => {
  if (!id) throw notFound("Webhook not found");
  return id;
};

/** One webhook and its recent deliveries (id, event, status, attempts, last error code). */
export const GET = webhookRoute("webhooks:read", "read", async (p, _req, id) => {
  const webhook = await getWebhook(p.userId, need(id));
  if (webhook.projectId && !tokenAllowsProject(p, webhook.projectId)) throw notFound("Webhook not found");
  // An account-wide webhook's log covers every project, so a token limited to some of them gets none of it.
  const hidden = !webhook.projectId && !!p.projectIds?.length;
  return { data: { webhook: channelFor(p, webhook), deliveries: hidden ? [] : await listDeliveries(p.userId, need(id)) } };
});

/** Change the URL, the events or whether it is active. */
export const PATCH = webhookRoute("webhooks:write", "write", async (p, req, id) => ({
  data: { webhook: await updateWebhook(p.userId, need(id), await readObjectBody(req)) },
}));

export const DELETE = webhookRoute("webhooks:write", "write", async (p, _req, id) => {
  await deleteWebhook(p.userId, need(id));
  return { data: { ok: true } };
});
