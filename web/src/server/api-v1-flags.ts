import type { Endpoint, HttpMethod } from "@/server/api-v1-kit";

/**
 * Flags that tell an AI agent or a client which operations delete or overwrite
 * data (`x-destructive`) and which take or return secret values (`x-sensitive`).
 *
 * Most flags are already set where each route is defined (`destructive` and
 * `sensitive` on the endpoint). `sensitive` there means the answer holds a secret,
 * so it is never kept for an Idempotency-Key. An operation that only accepts a
 * secret belongs here instead: its answer is safe to replay, and a retry gets it.
 * This table adds the flags no definition carries, keyed by method and route path,
 * so the flags are reviewed in one place.
 * `operationFlags` is the only reader: the OpenAPI document, the agent spec and
 * the MCP annotations all go through it, so they cannot disagree.
 *
 * An operation is unflagged unless a definition or a row here flags it.
 */

export type OperationFlagRule = {
  method: HttpMethod;
  /** The route path as the endpoint has it, without the /api/v1 prefix. */
  path: string;
  destructive?: true;
  sensitive?: true;
  /** Why the flag is needed. Shown to a reviewer; not sent to clients. */
  reason: string;
};

export const OPERATION_FLAG_RULES: readonly OperationFlagRule[] = [
  {
    method: "GET",
    path: "/projects/{projectId}/env/values",
    sensitive: true,
    reason: "Returns the values of variables that are marked non-secret.",
  },
  {
    method: "POST",
    path: "/projects/{projectId}/env",
    sensitive: true,
    reason: "Accepts variable values, which can be secrets.",
  },
  {
    method: "PUT",
    path: "/projects/{projectId}/env",
    sensitive: true,
    reason: "Accepts variable values, which can be secrets.",
  },
  {
    method: "PUT",
    path: "/projects/{projectId}/env/{key}",
    sensitive: true,
    reason: "Accepts a variable's value, which can be a secret.",
  },
  {
    method: "POST",
    path: "/environments/{environmentId}/variables",
    sensitive: true,
    reason: "Accepts shared variable values, which can be secrets.",
  },
  {
    method: "PUT",
    path: "/environments/{environmentId}/variables",
    sensitive: true,
    reason: "Accepts shared variable values, which can be secrets.",
  },
  {
    method: "PUT",
    path: "/projects/{projectId}/build-secrets/{name}",
    sensitive: true,
    reason: "Accepts the value of a build secret.",
  },
  {
    method: "PUT",
    path: "/registry-credentials",
    sensitive: true,
    reason: "Accepts a registry password or token.",
  },
  {
    method: "PUT",
    path: "/env-sets/{setId}/env/{key}",
    sensitive: true,
    reason: "Accepts the value of a shared variable, which can be a secret.",
  },
  {
    method: "PUT",
    path: "/projects/{projectId}/registry-credentials/{registry}",
    sensitive: true,
    reason: "Accepts a registry password or token.",
  },
  {
    method: "POST",
    path: "/projects/{projectId}/build-credentials",
    sensitive: true,
    reason: "Returns the build token once, by the call that makes it.",
  },
  {
    method: "PATCH",
    path: "/notification-channels/{channelId}",
    sensitive: true,
    reason: "Accepts a webhook URL, which carries the secret for the receiving service.",
  },
  {
    method: "POST",
    path: "/notification-destinations",
    sensitive: true,
    reason: "Accepts a webhook URL, which carries the secret for the receiving service.",
  },
  {
    method: "PATCH",
    path: "/notification-destinations/{destinationId}",
    sensitive: true,
    reason: "Accepts a webhook URL, which carries the secret for the receiving service.",
  },
  {
    method: "PUT",
    path: "/smtp",
    sensitive: true,
    reason: "Accepts the SMTP password.",
  },
  {
    method: "PUT",
    path: "/domains/{domainId}/protection",
    sensitive: true,
    reason: "Accepts the shared password that protects a domain.",
  },
  {
    method: "PUT",
    path: "/projects/{projectId}/jobs/{jobId}/steps",
    destructive: true,
    reason: "Replaces every step of the job; the old steps are lost, as with replace-all variable writes.",
  },
];

const RULE_BY_OPERATION = new Map(OPERATION_FLAG_RULES.map((rule) => [`${rule.method} ${rule.path}`, rule]));

export type OperationFlags = { destructive: boolean; sensitive: boolean };

/** The effective flags of one operation: its own definition's flags, plus any row of the table. */
export function operationFlags(ep: Pick<Endpoint, "method" | "path" | "destructive" | "sensitive">): OperationFlags {
  const rule = RULE_BY_OPERATION.get(`${ep.method} ${ep.path}`);
  return {
    destructive: ep.destructive === true || rule?.destructive === true,
    sensitive: ep.sensitive === true || rule?.sensitive === true,
  };
}

/** The `x-` keys to put on an operation. Unflagged operations get no keys at all. */
export function flagExtensions(flags: OperationFlags): Record<string, true> {
  return {
    ...(flags.destructive ? { "x-destructive": true as const } : {}),
    ...(flags.sensitive ? { "x-sensitive": true as const } : {}),
  };
}
