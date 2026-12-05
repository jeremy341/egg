import { randomUUID } from "node:crypto";
import { getDb, schema } from "@/server/db";
import { HttpError } from "@/server/http";
import type { ProjectRow } from "@/server/projects";
import { getServerForUser, withServerSession } from "@/server/servers";
import { SshError, shellQuote } from "@/server/ssh/connection";

export const MAX_TRIVY_REPORT_BYTES = 2 * 1024 * 1024;
const MAX_TRIVY_STDERR_BYTES = 8 * 1024;
const MAX_SSH_OUTPUT_BYTES = MAX_TRIVY_REPORT_BYTES + 16 * 1024;
const TRIVY_TIMEOUT_MS = 135_000;
const TRIVY_META_PREFIX = "__EGG_TRIVY_META__";

export type ImageScanSummary = {
  critical: number;
  high: number;
  medium: number;
  low: number;
  unknown: number;
};

export type ScanProjectImageResult =
  | { scanned: false; reason: "scanner_missing"; imageRef: string }
  | ({
      scanned: true;
      id: string;
      projectId: string;
      imageRef: string;
      deploymentId: string | null;
      scanner: "trivy";
      scannedAt: string;
    } & ImageScanSummary);

type SessionReply = { code: number; stdout: string; stderr: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateImageRef(imageRef: string): void {
  if (!imageRef.trim() || imageRef.length > 512 || /[\u0000-\u001f\u007f]/.test(imageRef)) {
    throw new HttpError(400, "The image reference is invalid.", "validation");
  }
}

/** Count Trivy vulnerabilities, treating every unrecognized severity as unknown. */
export function summarizeTrivyReport(report: unknown): ImageScanSummary {
  if (!isRecord(report) || !Array.isArray(report.Results)) {
    throw new HttpError(502, "Trivy returned an invalid image scan report.", "upstream");
  }

  const summary: ImageScanSummary = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
  for (const result of report.Results) {
    if (!isRecord(result)) {
      throw new HttpError(502, "Trivy returned an invalid image scan report.", "upstream");
    }
    const vulnerabilities = result.Vulnerabilities;
    if (vulnerabilities === undefined || vulnerabilities === null) continue;
    if (!Array.isArray(vulnerabilities)) {
      throw new HttpError(502, "Trivy returned an invalid image scan report.", "upstream");
    }

    for (const vulnerability of vulnerabilities) {
      if (!isRecord(vulnerability)) {
        throw new HttpError(502, "Trivy returned an invalid image scan report.", "upstream");
      }
      const severity = typeof vulnerability.Severity === "string" ? vulnerability.Severity.toLowerCase() : "";
      switch (severity) {
        case "critical":
          summary.critical += 1;
          break;
        case "high":
          summary.high += 1;
          break;
        case "medium":
          summary.medium += 1;
          break;
        case "low":
          summary.low += 1;
          break;
        default:
          summary.unknown += 1;
      }
    }
  }
  return summary;
}

function boundedTrivyCommand(imageRef: string): string {
  const limit = MAX_TRIVY_REPORT_BYTES;
  return [
    "set +e",
    'report_file=$(mktemp) || exit 1',
    'error_file=$(mktemp) || { rm -f "$report_file"; exit 1; }',
    'trap \'rm -f "$report_file" "$error_file"\' EXIT',
    `trivy image --format json --quiet --timeout 2m ${shellQuote(imageRef)} >"$report_file" 2>"$error_file"`,
    "scan_status=$?",
    'report_bytes=$(wc -c < "$report_file" | tr -d \'[:space:]\')',
    "truncated=0",
    `[ "$report_bytes" -gt ${limit} ] && truncated=1`,
    `head -c ${limit} "$report_file"`,
    `printf '${TRIVY_META_PREFIX}%s\\n' "$truncated" >&2`,
    `head -c ${MAX_TRIVY_STDERR_BYTES} "$error_file" >&2`,
    "exit \"$scan_status\"",
  ].join("\n");
}

function truncatedFrom(stderr: string): boolean {
  const firstLine = stderr.split(/\r?\n/, 1)[0];
  const match = new RegExp(`^${TRIVY_META_PREFIX}([01])$`).exec(firstLine);
  if (!match) throw new HttpError(502, "Trivy did not return a complete bounded scan result.", "upstream");
  return match[1] === "1";
}

function scannerMissing(reply: SessionReply): boolean {
  return reply.code === 127 || /not found/i.test(reply.stderr);
}

/** Run Trivy on the project's server and save a bounded private report with its public summary. */
export async function scanProjectImage(args: {
  project: ProjectRow;
  deploymentId?: string;
  imageRef: string;
}): Promise<ScanProjectImageResult> {
  validateImageRef(args.imageRef);
  const server = await getServerForUser(args.project.userId, args.project.serverId);

  let reply: SessionReply;
  try {
    reply = await withServerSession(server, (session) =>
      session.exec(boundedTrivyCommand(args.imageRef), {
        timeoutMs: TRIVY_TIMEOUT_MS,
        maxOutputBytes: MAX_SSH_OUTPUT_BYTES,
      })
    );
  } catch (error) {
    if (error instanceof SshError) {
      throw new HttpError(
        error.kind === "timeout" ? 504 : 502,
        error.kind === "timeout" ? "The image scan timed out on your container." : "Could not run the image scanner on your container.",
        "upstream"
      );
    }
    throw error;
  }

  if (scannerMissing(reply)) return { scanned: false, reason: "scanner_missing", imageRef: args.imageRef };
  if (reply.code !== 0) throw new HttpError(502, "Trivy could not scan the requested image.", "upstream");
  if (truncatedFrom(reply.stderr) || Buffer.byteLength(reply.stdout, "utf8") > MAX_TRIVY_REPORT_BYTES) {
    throw new HttpError(502, "Trivy's image scan report exceeded the 2 MB limit.", "upstream");
  }

  let report: unknown;
  try {
    report = JSON.parse(reply.stdout);
  } catch {
    throw new HttpError(502, "Trivy returned an invalid image scan report.", "upstream");
  }
  const summary = summarizeTrivyReport(report);
  const scannedAt = new Date();
  const id = randomUUID();
  const db = await getDb();
  await db.insert(schema.imageScanFindings).values({
    id,
    projectId: args.project.id,
    imageRef: args.imageRef,
    deploymentId: args.deploymentId ?? null,
    criticalCount: summary.critical,
    highCount: summary.high,
    mediumCount: summary.medium,
    lowCount: summary.low,
    unknownCount: summary.unknown,
    reportJson: reply.stdout,
    scanner: "trivy",
    scannedAt,
  });

  return {
    scanned: true,
    id,
    projectId: args.project.id,
    imageRef: args.imageRef,
    deploymentId: args.deploymentId ?? null,
    scanner: "trivy",
    scannedAt: scannedAt.toISOString(),
    ...summary,
  };
}
