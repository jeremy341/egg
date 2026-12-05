import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { tagAudit } from "@/server/api-v1-audit";
import { DESTINATION_KINDS, NOTIFICATION_EVENTS } from "@/server/db/schema";
import { endpoint, NOT_FOUND_NOTE, projectIdInput, type Endpoint } from "@/server/api-v1-kit";
import {
  createNotificationDestination,
  deleteNotificationDestination,
  listNotificationDestinations,
  listProjectNotificationDestinations,
  replayDestinationEvents,
  removeProjectNotificationDestination,
  sendTestDestination,
  setProjectNotificationDestination,
  updateNotificationDestination,
  MAX_DESTINATIONS_PER_USER,
  MAX_REPLAY_PER_CALL,
  MAX_ROUTES_PER_PROJECT,
  type DestinationDeliveryView,
  type DestinationReplaySummary,
  type DestinationRouteView,
  type DestinationView,
} from "@/server/notify";

/**
 * Notification destination endpoints: account-wide places to send messages
 * (Discord, Slack, a generic webhook receiver, or email via SMTP) and the per-project routes
 * that decide which destinations get alert and deployment events. The target
 * URL is a secret: it is validated on write, stored sealed, and never
 * returned — only its host is. Delivery outcomes land in the destination
 * delivery ledger, which the webhook endpoints also do.
 */

const destinationSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    kind: z.enum(DESTINATION_KINDS),
    host: z.string().describe("The hostname the destination points at. The URL itself is never returned."),
    enabled: z.boolean(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: "NotificationDestination" });

const destinationRouteSchema = z
  .object({
    destination: destinationSchema,
    events: z.array(z.enum(NOTIFICATION_EVENTS)).describe("Which event groups the destination receives for this project."),
  })
  .meta({ id: "NotificationRoute" });

const destinationDeliverySchema = z
  .object({
    id: z.string(),
    destinationId: z.string(),
    projectId: z.string().nullable(),
    event: z.string(),
    status: z.enum(["pending", "success", "failed"]),
    attempts: z.number().int(),
    lastErrorCode: z.string().nullable(),
    createdAt: z.string(),
    finishedAt: z.string().nullable(),
  })
  .meta({ id: "NotificationDelivery" });

export const notificationReplayResponseSchema = z
  .object({
    destinationId: z.string(),
    replayed: z.number().int(),
    skipped: z.number().int(),
    failures: z.array(z.object({ deliveryId: z.string(), errorCode: z.string().nullable() })),
  })
  .meta({ id: "NotificationReplaySummary" });

export type PublicNotificationDestination = DestinationView;
export type PublicNotificationRoute = DestinationRouteView;
export type PublicNotificationDelivery = DestinationDeliveryView;

export async function apiListNotificationDestinations(p: Principal) {
  requireScope(p, "notifications:read");
  return { destinations: await listNotificationDestinations(p.userId) };
}

export async function apiCreateNotificationDestination(p: Principal, input: unknown) {
  requireScope(p, "notifications:write");
  const destination = await tagAudit(p, "destination.create", () => createNotificationDestination(p.userId, input));
  return { destination };
}

export async function apiUpdateNotificationDestination(p: Principal, destinationId: string, changes: unknown) {
  requireScope(p, "notifications:write");
  const destination = await tagAudit(p, "destination.update", () =>
    updateNotificationDestination(p.userId, destinationId, changes)
  );
  return { destination };
}

export async function apiDeleteNotificationDestination(p: Principal, destinationId: string) {
  requireScope(p, "notifications:write");
  await tagAudit(p, "destination.delete", () => deleteNotificationDestination(p.userId, destinationId));
  return { deleted: true, destinationId };
}

export async function apiTestNotificationDestination(p: Principal, destinationId: string) {
  requireScope(p, "notifications:read");
  const delivery = await tagAudit(p, "destination.test", () => sendTestDestination(p.userId, destinationId));
  return { delivery };
}

export async function apiReplayNotificationDestination(
  p: Principal,
  destinationId: string,
  options: { limit?: number; since?: string }
): Promise<DestinationReplaySummary> {
  requireScope(p, "notifications:read");
  return tagAudit(p, "destination.replay", () => replayDestinationEvents(p.userId, destinationId, options));
}

export async function apiListProjectNotificationDestinations(p: Principal, projectId: string) {
  requireScope(p, "notifications:read");
  return { routes: await listProjectNotificationDestinations(p.userId, projectId) };
}

export async function apiSetProjectNotificationDestination(
  p: Principal,
  projectId: string,
  destinationId: string,
  input: { events: ("alerts" | "deployments")[] }
) {
  requireScope(p, "notifications:write");
  const route = await tagAudit(p, "destination.route", () =>
    setProjectNotificationDestination(p.userId, projectId, destinationId, input)
  );
  return { route };
}

export async function apiRemoveProjectNotificationDestination(p: Principal, projectId: string, destinationId: string) {
  requireScope(p, "notifications:write");
  await tagAudit(p, "destination.unroute", () =>
    removeProjectNotificationDestination(p.userId, projectId, destinationId)
  );
  return { deleted: true, projectId, destinationId };
}

const projectId = projectIdInput;
const destinationId = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe("The destination's id, from list_notification_destinations.");
const urlField = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .describe("Where messages go. Write-only: it is stored sealed and never returned. Discord wants a Discord incoming webhook URL, Slack a Slack incoming webhook URL, and webhook any HTTPS URL that passes the outbound webhook rules. Email wants a mailto: address such as mailto:you@example.com.");

export const NOTIFICATION_DESTINATION_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "list_notification_destinations",
    method: "GET",
    path: "/notification-destinations",
    scope: "notifications:read",
    bucket: "read",
    tag: "Notifications",
    summary: "List notification destinations",
    description:
      "List the token owner's notification destinations: each with its id, name, kind (discord, slack, webhook or email), the host it points at, and whether it is enabled. The target URLs are never returned.",
    response: z.object({ destinations: z.array(destinationSchema) }),
    run: (p) => apiListNotificationDestinations(p),
  }),
  endpoint({
    id: "create_notification_destination",
    method: "POST",
    path: "/notification-destinations",
    scope: "notifications:write",
    bucket: "write",
    status: 201,
    tag: "Notifications",
    summary: "Create a notification destination",
    description: `Add a place to send messages. Discord and Slack accept only their own incoming webhook addresses; a webhook destination accepts any HTTPS URL that passes the outbound webhook safety rules, and receives JSON posts. The URL is validated, stored sealed and never shown again; only its host comes back. A new destination sends nothing until a project is routed to it (set_project_notification_destination). Returns 400 for a URL the kind refuses and 409 at ${MAX_DESTINATIONS_PER_USER} destinations per account.`,
    body: {
      name: z.string().trim().min(1).max(60).describe("The destination's name, up to 60 characters."),
      kind: z.enum(DESTINATION_KINDS).describe("discord, slack, webhook or email."),
      url: urlField,
      enabled: z.boolean().optional().describe("Default true. A disabled destination receives nothing."),
    },
    response: z.object({ destination: destinationSchema }),
    errors: [400, 409],
    run: (p, i) => apiCreateNotificationDestination(p, i),
  }),
  endpoint({
    id: "update_notification_destination",
    method: "PATCH",
    path: "/notification-destinations/{destinationId}",
    scope: "notifications:write",
    bucket: "write",
    tag: "Notifications",
    summary: "Change a notification destination",
    description: `Rename a destination, replace its URL (re-validated for the destination's kind), or turn it on or off. Send at least one field. Disabling stops deliveries without deleting the routes; enabling resumes them. ${NOT_FOUND_NOTE}`,
    pathParams: { destinationId },
    body: {
      name: z.string().trim().min(1).max(60).optional(),
      url: urlField.optional(),
      enabled: z.boolean().optional(),
    },
    response: z.object({ destination: destinationSchema }),
    errors: [400, 404],
    run: (p, i) => {
      const { destinationId: id, ...changes } = i;
      return apiUpdateNotificationDestination(p, id, changes);
    },
  }),
  endpoint({
    id: "delete_notification_destination",
    method: "DELETE",
    path: "/notification-destinations/{destinationId}",
    scope: "notifications:write",
    bucket: "write",
    tag: "Notifications",
    summary: "Delete a notification destination",
    description: `DESTRUCTIVE and permanent. Delete a destination and every route to it; projects stop sending there immediately. Only use when the user asked. ${NOT_FOUND_NOTE}`,
    pathParams: { destinationId },
    response: z.object({ deleted: z.boolean(), destinationId: z.string() }),
    errors: [400, 404],
    destructive: true,
    run: (p, i) => apiDeleteNotificationDestination(p, i.destinationId),
  }),
  endpoint({
    id: "test_notification_destination",
    method: "POST",
    path: "/notification-destinations/{destinationId}/test",
    scope: "notifications:read",
    bucket: "write",
    tag: "Notifications",
    summary: "Send a test message to a destination",
    description: `Post one plainly-labelled test message to the destination, so it is visible to whoever reads that channel. One attempt, no retries; the returned delivery record says success or failed (with a short error code) rather than this failing. Only use when the user asked. ${NOT_FOUND_NOTE}`,
    pathParams: { destinationId },
    response: z.object({ delivery: destinationDeliverySchema }),
    errors: [400, 404],
    run: (p, i) => apiTestNotificationDestination(p, i.destinationId),
  }),
  endpoint({
    id: "replay_destination_events",
    method: "POST",
    path: "/notification-destinations/{destinationId}/replay",
    scope: "notifications:read",
    bucket: "write",
    tag: "Notifications",
    summary: "Replay recent failed deliveries to a destination",
    description: `Re-send recent failed deployment and alert deliveries to this destination. Each message title starts with "Replay:" so channel readers can tell it is a replay. Delivery failures are included in the response rather than thrown. At most ${MAX_REPLAY_PER_CALL} messages are attempted per call. Only use when the user asked. ${NOT_FOUND_NOTE}`,
    pathParams: { destinationId },
    body: {
      limit: z.number().int().min(1).max(50).optional().describe("How many recent failed deliveries to inspect (default 10, maximum 50)."),
      since: z.string().datetime().optional().describe("Only include failed deliveries created at or after this ISO date and time."),
    },
    response: notificationReplayResponseSchema,
    errors: [400, 404, 409],
    run: (p, i) => apiReplayNotificationDestination(p, i.destinationId, { limit: i.limit, since: i.since }),
  }),
  endpoint({
    id: "list_project_notification_destinations",
    method: "GET",
    path: "/projects/{projectId}/notification-destinations",
    scope: "notifications:read",
    bucket: "read",
    tag: "Notifications",
    summary: "List where a project sends",
    description: `List the destinations a project routes to, each with the event groups it receives: alerts (custom alert rules firing and resolving) and deployments (successes and failures). ${NOT_FOUND_NOTE}`,
    pathParams: { projectId },
    response: z.object({ routes: z.array(destinationRouteSchema) }),
    errors: [400, 404],
    run: (p, i) => apiListProjectNotificationDestinations(p, i.projectId),
  }),
  endpoint({
    id: "set_project_notification_destination",
    method: "PUT",
    path: "/projects/{projectId}/notification-destinations/{destinationId}",
    scope: "notifications:write",
    bucket: "write",
    tag: "Notifications",
    summary: "Route a destination to a project",
    description: `Start sending a destination the project's events, or replace the event groups it receives: pass events as a list over alerts and deployments. The destination must already exist and belong to the account. A disabled destination is routed but receives nothing until enabled. Returns 409 at ${MAX_ROUTES_PER_PROJECT} destinations per project. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId, destinationId },
    body: {
      events: z
        .array(z.enum(NOTIFICATION_EVENTS))
        .min(1)
        .max(NOTIFICATION_EVENTS.length)
        .describe("Which event groups to send: alerts, deployments, or both."),
    },
    response: z.object({ route: destinationRouteSchema }),
    errors: [400, 404, 409],
    run: (p, i) => apiSetProjectNotificationDestination(p, i.projectId, i.destinationId, { events: i.events }),
  }),
  endpoint({
    id: "remove_project_notification_destination",
    method: "DELETE",
    path: "/projects/{projectId}/notification-destinations/{destinationId}",
    scope: "notifications:write",
    bucket: "write",
    tag: "Notifications",
    summary: "Stop sending a project to a destination",
    description: `Remove the route so the project stops sending this destination its events. The destination itself is kept. Returns 404 if the project does not send to it. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId, destinationId },
    response: z.object({ deleted: z.boolean(), projectId: z.string(), destinationId: z.string() }),
    errors: [400, 404],
    destructive: true,
    run: (p, i) => apiRemoveProjectNotificationDestination(p, i.projectId, i.destinationId),
  }),
];
