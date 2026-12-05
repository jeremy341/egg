import { and, eq } from "drizzle-orm";
import { newId } from "@/server/crypto";
import { getDb, schema, withLockRetry, type Db } from "@/server/db";
import { notFound } from "@/server/http";
import {
  type ConfigFindingKind,
  type ConfigFindingSeverity,
} from "@/server/db/schema";

/**
 * The per-project configuration review behind the security view. Unlike the
 * private vulnerability-report inbox, this scans the project's own stored
 * settings - the fields on the projects row - for things a deploy will run
 * with or expose. It is a projection: every scan recomputes the findings from
 * the current settings and diffs them into `config_security_findings`, so the
 * rows always describe the configuration as it is now, with `firstSeenAt` and
 * `resolvedAt` remembering the history.
 *
 * What it looks at is deliberately bounded to what Egg stores on the control
 * plane. A prebuilt image reference is stored here and checked for mutable
 * tags; arbitrary image references inside a Compose file are only available
 * on the container at deploy time and remain out of scope.
 */

// ---------------------------------------------------------------- the checks

/** The stored command fields a credential can end up in. */
export type ConfigCommandField = "installCommand" | "buildCommand" | "startCommand";

export type ConfigScanInput = {
  installCommand: string | null;
  buildCommand: string | null;
  startCommand: string | null;
  prebuiltImage: string | null;
  statusKey: string | null;
  homepageFeed: boolean;
  buildCacheEnabled: boolean;
};

export type ConfigFindingDraft = {
  kind: ConfigFindingKind;
  fingerprint: string;
  severity: ConfigFindingSeverity;
  detail: string;
};

/**
 * Token formats that are unambiguous on sight. The label names the family
 * without repeating any part of the matched value.
 */
const TOKEN_FAMILIES: [RegExp, string][] = [
  [/github_pat_[A-Za-z0-9_]{20,}/g, "a GitHub fine-grained personal access token"],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, "a GitHub token"],
  [/sk_live_[A-Za-z0-9]{16,}/g, "a Stripe secret key"],
  [/sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/g, "an OpenAI API key"],
  [/sk-ant-[A-Za-z0-9_-]{20,}/g, "an Anthropic API key"],
  [/xox[abpsr]-[A-Za-z0-9-]{10,}/g, "a Slack token"],
  [/AKIA[0-9A-Z]{16}/g, "an AWS access key id"],
  [/glpat-[A-Za-z0-9_-]{20,}/g, "a GitLab personal token"],
  [/npm_[A-Za-z0-9]{30,}/g, "an npm publish token"],
  [/dop_v1_[a-f0-9]{64}/g, "a DigitalOcean token"],
];

/** `scheme://user:password@host` in any command. */
const URL_PASSWORD = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/;

/**
 * `--api-key=...`, `--password ...`, and their environment-assignment shape
 * `API_KEY=...`. The name must say credential; the value must be long enough
 * to be one, look random rather than a placeholder, and not be a shell
 * variable reference like `$MY_TOKEN`.
 */
const FLAG_ASSIGNMENT =
  /(?:^|[\s])(--[A-Za-z0-9_-]*(?:password|passwd|secret|token|api-?key|access-?key|private-?key))(?:=|\s+)("([^"]+)"|'([^']+)'|[^\s;&'|]{8,})/gi;
const ENV_ASSIGNMENT =
  /(?:^|[;&\s])([A-Za-z_][A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY))=((?:"([^"]+)"|'([^']+)'|[^\s;&'|]{8,}))/g;

const PLACEHOLDER_VALUES = /^(?:\$|\$\{|%|<)/;

/** Rough randomness: bits of Shannon entropy per character. */
export function entropyPerChar(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

const CREDENTIAL_VALUE_MIN = 8;

/** A value that plausibly is a secret rather than a placeholder or a variable reference. */
function looksLikeSecretValue(raw: string): boolean {
  const value = raw.replace(/^["']|["']$/g, "");
  if (value.length < CREDENTIAL_VALUE_MIN) return false;
  if (PLACEHOLDER_VALUES.test(value)) return false;
  return entropyPerChar(value) >= 3;
}

type Spot = { label: string };

/**
 * One spot per credential-looking fragment, in the order the text mentions
 * them. Labels describe what was found and never quote it back.
 */
export function secretSpots(command: string): Spot[] {
  const spots: Spot[] = [];
  const covered: [number, number][] = [];
  const overlaps = (start: number, end: number) =>
    covered.some(([s, e]) => start < e && end > s);

  for (const [pattern, family] of TOKEN_FAMILIES) {
    pattern.lastIndex = 0;
    for (let m = pattern.exec(command); m; m = pattern.exec(command)) {
      covered.push([m.index, m.index + m[0].length]);
      spots.push({ label: `${family} written out in plain text` });
    }
  }
  if (URL_PASSWORD.test(command)) {
    const m = URL_PASSWORD.exec(command)!;
    if (!overlaps(m.index, m.index + m[0].length)) {
      covered.push([m.index, m.index + m[0].length]);
      spots.push({ label: "a URL with an embedded password" });
    }
  }
  for (const pattern of [FLAG_ASSIGNMENT, ENV_ASSIGNMENT]) {
    pattern.lastIndex = 0;
    for (let m = pattern.exec(command); m; m = pattern.exec(command)) {
      if (overlaps(m.index, m.index + m[0].length) || !looksLikeSecretValue(m[2])) continue;
      covered.push([m.index, m.index + m[0].length]);
      spots.push({ label: `a credential-looking value passed through "${m[1]}"` });
    }
  }
  return spots;
}

const SECRET_TAIL =
  "Commands are stored in plain text, printed in build logs and kept in the service's unit file; pass it as an environment variable instead.";

function secretFindings(field: ConfigCommandField, command: string): ConfigFindingDraft[] {
  const spots = secretSpots(command);
  return spots.map((spot, index) => ({
    kind: "plaintext_secret" as const,
    fingerprint: `${field}:${index}`,
    severity: "high" as const,
    detail: `${field} contains ${spot.label}. ${SECRET_TAIL}`,
  }));
}

function publicExposureFindings(input: ConfigScanInput): ConfigFindingDraft[] {
  const drafts: ConfigFindingDraft[] = [];
  if (input.statusKey) {
    drafts.push({
      kind: "public_exposure",
      fingerprint: "status_page",
      severity: "low",
      detail:
        "This project publishes a public status page; anyone with its unguessable link can see its uptime and incidents. Disable the status page if that should stay private.",
    });
  }
  if (input.homepageFeed) {
    drafts.push({
      kind: "public_exposure",
      fingerprint: "homepage_feed",
      severity: "low",
      detail:
        "This project's latest deployments are listed on the public Egg homepage. Only repositories GitHub confirms are public are honoured, but the deployment list itself is public.",
    });
  }
  return drafts;
}

function cachePrivacyFindings(input: ConfigScanInput): ConfigFindingDraft[] {
  if (!input.buildCacheEnabled) return [];
  return [
    {
      kind: "cache_privacy",
      fingerprint: "download_cache",
      severity: "low",
      detail:
        "The download cache may retain private packages between deploys. It is an opt-in convenience on the container, not a sandbox; turn it off if the project's dependencies should not be cached.",
    },
  ];
}

const MUTABLE_IMAGE_TAGS = new Set(["latest", "main", "master", "dev", "nightly"]);

function mutableImageTagFindings(prebuiltImage: string | null): ConfigFindingDraft[] {
  if (!prebuiltImage || prebuiltImage.includes("@sha256:")) return [];

  const colon = prebuiltImage.lastIndexOf(":");
  const suffix = colon < 0 ? null : prebuiltImage.slice(colon + 1);
  // A registry port's colon is followed by a slash, e.g. registry.example.com:5000/img.
  const tag = suffix && !suffix.includes("/") ? suffix.toLowerCase() : null;
  if (tag !== null && !MUTABLE_IMAGE_TAGS.has(tag)) return [];

  return [
    {
      kind: "mutable_image_tag",
      fingerprint: "prebuilt_image_tag",
      severity: "medium",
      detail:
        "This project deploys a prebuilt image using a tag that can change under it. A rebuild may silently run different bytes; pin a specific version tag or digest so deploys are reproducible.",
    },
  ];
}

/** Every finding the current settings produce, in a stable order (highest severity first). */
export function reviewConfig(input: ConfigScanInput): ConfigFindingDraft[] {
  const fields: ConfigCommandField[] = ["installCommand", "buildCommand", "startCommand"];
  const drafts: ConfigFindingDraft[] = [];
  for (const field of fields) {
    const command = input[field];
    if (command) drafts.push(...secretFindings(field, command));
  }
  drafts.push(...mutableImageTagFindings(input.prebuiltImage));
  drafts.push(...publicExposureFindings(input));
  drafts.push(...cachePrivacyFindings(input));
  return drafts;
}

const severityRank: Record<ConfigFindingSeverity, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

// ------------------------------------------------------------------ the scan

export type ConfigFindingView = {
  id: string;
  kind: ConfigFindingKind;
  fingerprint: string;
  severity: ConfigFindingSeverity;
  detail: string;
  status: (typeof schema.configSecurityFindings.$inferSelect)["status"];
  firstSeenAt: Date;
  lastSeenAt: Date;
};

export type ConfigScanResult = {
  projectId: string;
  scannedAt: Date;
  findings: ConfigFindingView[];
};

function sortFindings(rows: ConfigFindingView[]): ConfigFindingView[] {
  return [...rows].sort(
    (a, b) =>
      severityRank[a.severity] - severityRank[b.severity] ||
      a.kind.localeCompare(b.kind) ||
      a.fingerprint.localeCompare(b.fingerprint)
  );
}

function toView(row: typeof schema.configSecurityFindings.$inferSelect): ConfigFindingView {
  return {
    id: row.id,
    kind: row.kind,
    fingerprint: row.fingerprint,
    severity: row.severity,
    detail: row.detail,
    status: row.status,
    firstSeenAt: row.firstSeenAt,
    lastSeenAt: row.lastSeenAt,
  };
}

function inputFor(project: typeof schema.projects.$inferSelect): ConfigScanInput {
  return {
    installCommand: project.installCommand,
    buildCommand: project.buildCommand,
    startCommand: project.startCommand,
    prebuiltImage: project.prebuiltImage,
    statusKey: project.statusKey,
    homepageFeed: project.homepageFeed,
    buildCacheEnabled: project.buildCacheEnabled,
  };
}

/**
 * Write one scan's findings for a project. Findings that are still produced
 * stay open (and get their severity and wording refreshed); ones that stopped
 * being produced are resolved; a resolved one that returns reopens.
 */
async function applyFindings(
  db: Db,
  projectId: string,
  drafts: ConfigFindingDraft[],
  now: Date
): Promise<ConfigFindingView[]> {
  await withLockRetry(() =>
    db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(schema.configSecurityFindings)
        .where(eq(schema.configSecurityFindings.projectId, projectId));
      const byKey = new Map(rows.map((r) => [`${r.kind}:${r.fingerprint}`, r]));
      const seen = new Set<string>();
      for (const draft of drafts) {
        const key = `${draft.kind}:${draft.fingerprint}`;
        seen.add(key);
        const existing = byKey.get(key);
        if (existing) {
          await tx
            .update(schema.configSecurityFindings)
            .set({
              severity: draft.severity,
              detail: draft.detail,
              status: "open",
              resolvedAt: null,
              lastSeenAt: now,
            })
            .where(eq(schema.configSecurityFindings.id, existing.id));
        } else {
          await tx.insert(schema.configSecurityFindings).values({
            id: newId(),
            projectId,
            kind: draft.kind,
            fingerprint: draft.fingerprint,
            severity: draft.severity,
            detail: draft.detail,
            status: "open",
            firstSeenAt: now,
            lastSeenAt: now,
          });
        }
      }
      for (const row of rows) {
        const key = `${row.kind}:${row.fingerprint}`;
        if (!seen.has(key) && row.status === "open") {
          await tx
            .update(schema.configSecurityFindings)
            .set({ status: "resolved", resolvedAt: now })
            .where(eq(schema.configSecurityFindings.id, row.id));
        }
      }
    })
  );
  const open = await db
    .select()
    .from(schema.configSecurityFindings)
    .where(and(eq(schema.configSecurityFindings.projectId, projectId), eq(schema.configSecurityFindings.status, "open")));
  return sortFindings(open.map(toView));
}

/** Recompute the findings for one project from its stored settings. */
export async function scanProjectConfigSecurity(projectId: string): Promise<ConfigScanResult> {
  const db = await getDb();
  const project = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get();
  if (!project) throw notFound("Project not found");
  const now = new Date();
  const findings = await applyFindings(db, projectId, reviewConfig(inputFor(project)), now);
  return { projectId, scannedAt: now, findings };
}

/** The project's open findings, in review order. A scan refreshes them; this only reads. */
export async function listProjectConfigFindings(projectId: string): Promise<ConfigFindingView[]> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(schema.configSecurityFindings)
    .where(and(eq(schema.configSecurityFindings.projectId, projectId), eq(schema.configSecurityFindings.status, "open")));
  return sortFindings(rows.map(toView));
}

/**
 * The scan refresh wired after project settings change. A failed review must
 * never fail the settings change that triggered it, so every error is
 * swallowed with a warning - including a database that does not have the
 * findings table yet.
 */
export async function refreshConfigSecurityForProject(projectId: string): Promise<void> {
  try {
    await scanProjectConfigSecurity(projectId);
  } catch (err) {
    console.warn(
      `config security scan failed for project ${projectId}`,
      err instanceof Error ? err.message : err
    );
  }
}
