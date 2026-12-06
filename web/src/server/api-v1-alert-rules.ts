import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { tagAudit } from "@/server/api-v1-audit";
import { ALERT_METRICS } from "@/server/db/schema";
import { endpoint, NOT_FOUND_NOTE, projectIdInput, type Endpoint } from "@/server/api-v1-kit";
import {
  createAlertRule,
  deleteAlertRule,
  listAlertRules,
  updateAlertRule,
  MAX_ALERT_RULES_PER_PROJECT,
  type AlertRuleView,
} from "@/server/notify";

/**
 * Custom alert rule endpoints: per-project rules that fire when a metric has
 * been over a threshold for a hold duration and resolve when it has been back
 * under for another. The scope is checked first, then the input, then
 * ownership (404 for anything that is not the token owner's). The monitor
 * evaluates the rules on each pass; these endpoints only manage them.
 */

const alertMetric = z
  .enum(ALERT_METRICS)
  .describe("What to watch: cpu (1-minute load as a share of the cores), memory or disk (whole-container shares), or response_ms (how long the health path takes to answer).");

const alertRuleSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    metric: z.enum(ALERT_METRICS),
    threshold: z.number().int(),
    holdSeconds: z.number().int().min(0).max(86_400),
    resolveSeconds: z.number().int().min(0).max(86_400),
    enabled: z.boolean(),
    firing: z.boolean().describe("True while the rule is firing and has not resolved."),
    breachSince: z.string().nullable(),
    recoveredSince: z.string().nullable(),
    firedAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: "AlertRule" });

export type PublicAlertRule = AlertRuleView;

export async function apiListAlertRules(p: Principal, projectId: string) {
  requireScope(p, "alerts:read");
  return { rules: await listAlertRules(p.userId, projectId) };
}

export async function apiCreateAlertRule(p: Principal, projectId: string, input: unknown) {
  requireScope(p, "alerts:write");
  const rule = await tagAudit(p, "alert_rule.create", () => createAlertRule(p.userId, projectId, input));
  return { rule };
}

export async function apiUpdateAlertRule(p: Principal, projectId: string, ruleId: string, changes: unknown) {
  requireScope(p, "alerts:write");
  const rule = await tagAudit(p, "alert_rule.update", () => updateAlertRule(p.userId, projectId, ruleId, changes));
  return { rule };
}

export async function apiDeleteAlertRule(p: Principal, projectId: string, ruleId: string) {
  requireScope(p, "alerts:write");
  await tagAudit(p, "alert_rule.delete", () => deleteAlertRule(p.userId, projectId, ruleId));
  return { deleted: true, ruleId };
}

const projectId = projectIdInput;
const ruleId = z.string().trim().min(1).max(100).describe("The rule's id, from list_alert_rules.");
const nameField = z.string().trim().min(1).max(60).describe("The rule's name, up to 60 characters. Shown in the messages it sends.");
const thresholdField = z
  .number({ error: "The threshold must be a whole number." })
  .int("The threshold must be a whole number.")
  .describe("Fire when the metric reaches it. Whole percents (1 to 100) for cpu, memory and disk; 50 to 60000 ms for response_ms.");
const holdField = z
  .number({ error: "Durations must be whole seconds from 0 to 86400." })
  .int("Durations must be whole seconds.")
  .min(0)
  .max(86_400)
  .describe("How long the metric must stay over the threshold before the rule fires. Default 0: the first check over it.");

export const ALERT_RULE_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "list_alert_rules",
    method: "GET",
    path: "/projects/{projectId}/alert-rules",
    scope: "alerts:read",
    bucket: "read",
    tag: "Notifications",
    summary: "List a project's alert rules",
    description: `List a project's custom alert rules with their metric, threshold, hold and resolve durations, and whether each is firing right now. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId },
    response: z.object({ rules: z.array(alertRuleSchema) }),
    errors: [400, 404],
    run: (p, i) => apiListAlertRules(p, i.projectId),
  }),
  endpoint({
    id: "create_alert_rule",
    method: "POST",
    path: "/projects/{projectId}/alert-rules",
    scope: "alerts:write",
    bucket: "write",
    status: 201,
    tag: "Notifications",
    summary: "Create an alert rule",
    description: `Add an alert rule to a project. The metric must stay over the threshold for holdSeconds of checks before the rule fires (default 0: the first check over it), so one spike does not page anyone; once firing it announces once, and once more when the metric has been back under for resolveSeconds (default 0). A rule sends to the destinations the project routes alert events to, and follows the project's alert mute. Returns 400 for a threshold outside the metric's bounds and 409 at ${MAX_ALERT_RULES_PER_PROJECT} rules per project. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId },
    body: {
      name: nameField,
      metric: alertMetric,
      threshold: thresholdField,
      holdSeconds: holdField,
      resolveSeconds: holdField.describe("How long the metric must stay back under the threshold before the rule resolves. Default 0."),
      enabled: z.boolean().optional().describe("Default true. A disabled rule is kept but not evaluated."),
    },
    response: z.object({ rule: alertRuleSchema }),
    errors: [400, 404, 409],
    run: (p, i) => apiCreateAlertRule(p, i.projectId, i),
  }),
  endpoint({
    id: "update_alert_rule",
    method: "PATCH",
    path: "/projects/{projectId}/alert-rules/{ruleId}",
    scope: "alerts:write",
    bucket: "write",
    tag: "Notifications",
    summary: "Change an alert rule",
    description: `Change a rule's name, metric, threshold, hold or resolve duration, or turn it on or off. Send at least one field. Changing the threshold does not clear the rule's breach clock; disable it to start over. Returns 400 for a threshold outside the metric's bounds. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId, ruleId },
    body: {
      name: nameField.optional(),
      metric: alertMetric.optional(),
      threshold: thresholdField.optional(),
      holdSeconds: holdField.optional(),
      resolveSeconds: holdField.optional(),
      enabled: z.boolean().optional(),
    },
    response: z.object({ rule: alertRuleSchema }),
    errors: [400, 404],
    run: (p, i) => apiUpdateAlertRule(p, i.projectId, i.ruleId, i),
  }),
  endpoint({
    id: "delete_alert_rule",
    method: "DELETE",
    path: "/projects/{projectId}/alert-rules/{ruleId}",
    scope: "alerts:write",
    bucket: "write",
    tag: "Notifications",
    summary: "Delete an alert rule",
    description: `DESTRUCTIVE and permanent. Delete an alert rule and its breach state; nothing fires again until a new rule is made. Only use when the user asked. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId, ruleId },
    response: z.object({ deleted: z.boolean(), ruleId: z.string() }),
    errors: [400, 404],
    destructive: true,
    run: (p, i) => apiDeleteAlertRule(p, i.projectId, i.ruleId),
  }),
];
