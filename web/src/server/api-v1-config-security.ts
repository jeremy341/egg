import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { audit } from "@/server/audit";
import {
  listProjectConfigFindings,
  scanProjectConfigSecurity,
} from "@/server/config-security";
import {
  CONFIG_FINDING_KINDS,
  CONFIG_FINDING_SEVERITIES,
  CONFIG_FINDING_STATUSES,
} from "@/server/db/schema";
import { endpoint, NOT_FOUND_NOTE, projectIdInput, type Endpoint } from "@/server/api-v1-kit";
import { getProjectForUser, getReadableProject } from "@/server/projects";

/**
 * The per-project configuration review: findings Egg computes from the
 * project's own stored settings (commands, prebuilt image references, public
 * surfaces, cache choices) and keeps as rows the owner can read and re-scan.
 * The checks and their wording live in `config-security.ts`; findings never
 * contain the value that triggered them, so the responses here are safe to show.
 */

const findingSchema = z
  .object({
    id: z.string(),
    kind: z.enum(CONFIG_FINDING_KINDS).describe("What kind of configuration problem this is."),
    fingerprint: z.string().describe("Stable key for this finding within the project; it survives re-scans."),
    severity: z.enum(CONFIG_FINDING_SEVERITIES).describe("high needs a fix before the next deploy; low is informational."),
    detail: z.string().describe("Plain-language description. Never contains the value that triggered it."),
    status: z.enum(CONFIG_FINDING_STATUSES).describe("open while the configuration still produces it; resolved once it stops."),
    firstSeenAt: z.string().describe("ISO timestamp of the first scan that produced it."),
    lastSeenAt: z.string().describe("ISO timestamp of the newest scan that still produced it."),
  })
  .meta({ id: "SecurityFinding" });

const findingsResponseSchema = z.object({
  projectId: z.string(),
  /** ISO timestamp of the newest scan that produced these findings, or null if none are open. */
  scannedAt: z.string().nullable(),
  findings: z.array(findingSchema),
});

function findingResponse(projectId: string, scannedAt: Date | null, findings: Awaited<ReturnType<typeof listProjectConfigFindings>>) {
  return {
    projectId,
    scannedAt: scannedAt ? scannedAt.toISOString() : null,
    findings: findings.map((f) => ({
      id: f.id,
      kind: f.kind,
      fingerprint: f.fingerprint,
      severity: f.severity,
      detail: f.detail,
      status: f.status,
      firstSeenAt: f.firstSeenAt.toISOString(),
      lastSeenAt: f.lastSeenAt.toISOString(),
    })),
  };
}

export async function apiListSecurityFindings(p: Principal, projectId: string) {
  requireScope(p, "projects:read");
  const project = await getReadableProject(p.userId, projectId);
  const findings = await listProjectConfigFindings(project.id);
  const scannedAt = findings.reduce<Date | null>(
    (latest, f) => (latest === null || f.lastSeenAt > latest ? f.lastSeenAt : latest),
    null
  );
  return findingResponse(project.id, scannedAt, findings);
}

export async function apiScanSecurityFindings(p: Principal, projectId: string) {
  requireScope(p, "projects:write");
  const project = await getProjectForUser(p.userId, projectId);
  const result = await scanProjectConfigSecurity(project.id);
  await audit(p.userId, "security.scan", project.id, {
    findings: result.findings.length,
    via: "api",
    token: p.tokenId,
  });
  return findingResponse(project.id, result.scannedAt, result.findings);
}

export const CONFIG_SECURITY_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "list_security_findings",
    method: "GET",
    path: "/projects/{projectId}/security",
    scope: "projects:read",
    bucket: "read",
    tag: "Projects",
    summary: "List a project's configuration security findings",
    description:
      "List the open findings of the project's configuration review: plain-text credentials in its install, build or start commands (which end up in build logs and the service unit file), prebuilt images that use mutable tags, public surfaces like the status page and the homepage feed, and privacy-relevant choices like the download cache. Each finding names what was found in plain language and never repeats the value that triggered it. Findings are recomputed when the project's settings change; use scan_security_findings to force one now. " +
      NOT_FOUND_NOTE,
    pathParams: { projectId: projectIdInput },
    response: findingsResponseSchema,
    errors: [400, 404],
    run: (p, i) => apiListSecurityFindings(p, i.projectId),
  }),
  endpoint({
    id: "scan_security_findings",
    method: "POST",
    path: "/projects/{projectId}/security/scan",
    scope: "projects:write",
    bucket: "write",
    tag: "Projects",
    summary: "Re-scan a project's configuration",
    description:
      "Recompute the project's configuration security findings from its current settings and store them. Findings that stopped applying are marked resolved; ones that return reopen. Returns the open findings after the scan. Nothing on the project itself is changed. " +
      NOT_FOUND_NOTE,
    pathParams: { projectId: projectIdInput },
    response: findingsResponseSchema,
    errors: [400, 404],
    run: (p, i) => apiScanSecurityFindings(p, i.projectId),
  }),
];
