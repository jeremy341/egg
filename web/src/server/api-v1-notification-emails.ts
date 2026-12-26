import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { endpoint, type Endpoint } from "@/server/api-v1-kit";
import { getEventEmailPrefs, setEventEmailPrefs } from "@/server/notification-emails";

/**
 * The token owner's own email choices for event kinds. They cover the owner's projects only and
 * can be changed only for oneself. Sign-in codes, invitations and security notices are not choices
 * and are always sent; the body is strict, so asking to switch one of them off is refused (400).
 */

const prefsSchema = z
  .object({
    alerts: z.boolean().describe("Email me alert events (a project is down, a resource is high, a scheduled job failed) for projects I own."),
    deployments: z.boolean().describe("Email me deployment events (a deploy finished or regressed) for projects I own."),
  });

export async function apiGetEventEmailPrefs(p: Principal) {
  requireScope(p, "notifications:read");
  return getEventEmailPrefs(p.userId);
}

export async function apiSetEventEmailPrefs(p: Principal, changes: unknown) {
  requireScope(p, "notifications:write");
  return setEventEmailPrefs(p.userId, changes);
}

export const NOTIFICATION_EMAIL_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "get_notification_email_prefs",
    method: "GET",
    path: "/me/notification-emails",
    scope: "notifications:read",
    bucket: "read",
    tag: "Notifications",
    summary: "Read my event email choices",
    description:
      "Read which event kinds the token owner receives by email at their own verified address, for projects they own: alerts and deployments. Both are off until chosen. Sign-in codes, invitations and security notices are always sent and are not listed here.",
    response: prefsSchema,
    errors: [],
    run: (p) => apiGetEventEmailPrefs(p),
  }),
  endpoint({
    id: "set_notification_email_prefs",
    method: "PUT",
    path: "/me/notification-emails",
    scope: "notifications:write",
    bucket: "write",
    tag: "Notifications",
    summary: "Change my event email choices",
    description:
      "Turn email for alerts and/or deployments on or off for the token owner, for projects they own. Send only the kinds to change; the others keep their value. Only the account owner's own choices can be changed. Sign-in codes, invitations and security notices cannot be switched off, and naming them is refused. The email goes to the account's verified address and needs the instance to have a mail transport.",
    body: {
      alerts: z.boolean().optional().describe("true to receive alert emails, false to stop them."),
      deployments: z.boolean().optional().describe("true to receive deployment emails, false to stop them."),
    },
    response: prefsSchema,
    errors: [400],
    run: (p, i) => apiSetEventEmailPrefs(p, i),
  }),
];
