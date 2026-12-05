import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import { SCOPES, type Scope } from "@/server/api-tokens";
import { IMAGE_SCAN_ENDPOINTS, apiListProjectImageScans, apiScanProjectImage } from "@/server/api-v1-image-scans";
import { schema } from "@/server/db";
import { dockerImageTag } from "@/server/deploy/remote";
import { serverDiscriminator } from "@/server/deploy/layout";
import { createProject, deployBranch } from "@/server/projects";
import { MAX_TRIVY_REPORT_BYTES, summarizeTrivyReport, scanProjectImage } from "@/server/image-scans";
import { useFreshDb } from "@/server/test/db";

vi.mock("@/server/servers", async (original) => {
  const real = await original<typeof import("@/server/servers")>();
  return { ...real, withServerSession: vi.fn() };
});

import { createServer, withServerSession } from "@/server/servers";

const report = {
  SchemaVersion: 2,
  ArtifactName: "ghcr.io/example/app:1.0.0",
  ArtifactType: "container_image",
  Results: [
    {
      Target: "alpine:3.20.3 (alpine 3.20.3)",
      Class: "os-pkgs",
      Type: "alpine",
      Vulnerabilities: [
        { VulnerabilityID: "CVE-2025-0001", PkgName: "busybox", InstalledVersion: "1.36.1", FixedVersion: "1.36.2", Severity: "CRITICAL" },
        { VulnerabilityID: "CVE-2025-0002", PkgName: "openssl", InstalledVersion: "3.3.2", FixedVersion: "3.3.3", Severity: "HIGH" },
        { VulnerabilityID: "CVE-2025-0003", PkgName: "curl", InstalledVersion: "8.10.0", FixedVersion: "8.10.1", Severity: "MEDIUM" },
        { VulnerabilityID: "CVE-2025-0004", PkgName: "libssl3", InstalledVersion: "3.3.2", FixedVersion: "3.3.3", Severity: "LOW" },
        { VulnerabilityID: "CVE-2025-0005", PkgName: "libc", InstalledVersion: "1.2.5", FixedVersion: null, Severity: "UNKNOWN" },
      ],
    },
    {
      Target: "app/package-lock.json",
      Class: "lang-pkgs",
      Type: "npm",
      Vulnerabilities: [
        { VulnerabilityID: "GHSA-0000", PkgName: "example-lib", InstalledVersion: "1.2.0", FixedVersion: "1.2.1", Severity: "HIGH" },
        { VulnerabilityID: "GHSA-0001", PkgName: "another-lib", InstalledVersion: "4.0.0", FixedVersion: null, Severity: "unlisted-by-source" },
      ],
    },
    { Target: "app/config", Class: "config", Type: "dockerfile", Vulnerabilities: null },
  ],
  // This field proves the API exposes summaries rather than re-serving raw JSON.
  PrivateScannerDetail: "raw-report-private-marker",
};
const reportJson = JSON.stringify(report);

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let me: { id: string };
let other: { id: string };
let serverId: string;
let nativeProjectId: string;
let dockerProjectId: string;
let theirProjectId: string;
let deploymentId: string;

const session = { exec: vi.fn() };
const principal = (userId: string, scopes: Scope[] = [...SCOPES]) => ({ userId, tokenId: "image-scan-token", scopes });

beforeAll(async () => {
  ctx = await useFreshDb();
  me = await upsertUser({ id: "scan-owner", name: "Sam", email: null, slackId: null });
  other = await upsertUser({ id: "scan-other", name: "Kim", email: null, slackId: null });
  serverId = (await createServer(me.id, "sam-scan")).id;
  const theirServerId = (await createServer(other.id, "kim-scan")).id;
  const base = { repoUrl: "https://github.com/example/app.git", runtime: "node" as const };
  nativeProjectId = (
    await createProject(me.id, { ...base, serverId, name: "Native", slug: "native-app", port: 3000 })
  ).id;
  dockerProjectId = (
    await createProject(me.id, {
      ...base,
      serverId,
      name: "Docker",
      slug: "docker-app",
      port: 3001,
      deploymentMode: "dockerfile",
      dockerfilePath: "Dockerfile",
    })
  ).id;
  theirProjectId = (
    await createProject(other.id, { ...base, serverId: theirServerId, name: "Theirs", slug: "their-app", port: 3002 })
  ).id;
  const deployment = await deployBranch(me.id, dockerProjectId);
  deploymentId = deployment.id;
  await ctx.db
    .update(schema.deployments)
    .set({ state: "ready", isCurrent: true, finishedAt: new Date() })
    .where(eq(schema.deployments.id, deploymentId));
});

afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(async () => {
  await ctx.db.delete(schema.imageScanFindings);
  session.exec.mockReset();
  session.exec.mockResolvedValue({ code: 0, stdout: reportJson, stderr: "__EGG_TRIVY_META__0\n" });
  vi.mocked(withServerSession).mockReset();
  vi.mocked(withServerSession).mockImplementation(async (_server, fn) => fn(session as never));
});

describe("Trivy report summarization", () => {
  it("counts realistic OS and language-package vulnerabilities by severity", () => {
    expect(summarizeTrivyReport(report)).toEqual({ critical: 1, high: 2, medium: 1, low: 1, unknown: 2 });
  });

  it("rejects malformed top-level and nested report shapes", () => {
    expect(() => summarizeTrivyReport({ Results: {} })).toThrow(/invalid image scan report/i);
    expect(() => summarizeTrivyReport({ Results: [{ Vulnerabilities: "unexpected" }] })).toThrow(/invalid image scan report/i);
  });
});

describe("scanProjectImage", () => {
  it("runs bounded Trivy JSON output over the server session and stores the private report", async () => {
    const project = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, dockerProjectId)).get();
    expect(project).toBeDefined();
    const imageRef = "ghcr.io/example/app:1.0.0";

    const result = await scanProjectImage({ project: project!, imageRef, deploymentId });

    expect(result).toMatchObject({
      scanned: true,
      imageRef,
      deploymentId,
      scanner: "trivy",
      critical: 1,
      high: 2,
      medium: 1,
      low: 1,
      unknown: 2,
    });
    const [command, options] = session.exec.mock.calls[0] as [string, { timeoutMs: number; maxOutputBytes: number }];
    expect(command).toContain("trivy image --format json --quiet --timeout 2m");
    expect(command).toContain("head -c 2097152");
    expect(command).toContain("'ghcr.io/example/app:1.0.0'");
    expect(options.timeoutMs).toBeGreaterThan(120_000);
    expect(options.maxOutputBytes).toBeGreaterThan(2 * 1024 * 1024);

    const [row] = await ctx.db.select().from(schema.imageScanFindings).where(eq(schema.imageScanFindings.projectId, dockerProjectId));
    expect(row.reportJson).toBe(reportJson);
    expect(row).toMatchObject({ criticalCount: 1, highCount: 2, mediumCount: 1, lowCount: 1, unknownCount: 2 });
  });

  it("returns scanner_missing without storing anything when Trivy is absent", async () => {
    session.exec.mockResolvedValueOnce({ code: 127, stdout: "", stderr: "__EGG_TRIVY_META__0\ntrivy: command not found" });
    const project = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, nativeProjectId)).get();
    expect(project).toBeDefined();

    await expect(scanProjectImage({ project: project!, imageRef: "alpine:3.20" })).resolves.toEqual({
      scanned: false,
      reason: "scanner_missing",
      imageRef: "alpine:3.20",
    });
    expect(await ctx.db.select().from(schema.imageScanFindings)).toEqual([]);
  });

  it("rejects an oversized truncated report without persisting it", async () => {
    session.exec.mockResolvedValueOnce({ code: 0, stdout: reportJson, stderr: "__EGG_TRIVY_META__1\n" });
    const project = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, nativeProjectId)).get();
    expect(project).toBeDefined();

    await expect(scanProjectImage({ project: project!, imageRef: "alpine:3.20" })).rejects.toThrow(/2 MB limit/);
    expect(await ctx.db.select().from(schema.imageScanFindings)).toEqual([]);
  });

  it("enforces the stdout byte cap locally even if the remote marker says it was not truncated", async () => {
    session.exec.mockResolvedValueOnce({ code: 0, stdout: "x".repeat(MAX_TRIVY_REPORT_BYTES + 1), stderr: "__EGG_TRIVY_META__0\n" });
    const project = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, nativeProjectId)).get();
    expect(project).toBeDefined();

    await expect(scanProjectImage({ project: project!, imageRef: "alpine:3.20" })).rejects.toThrow(/2 MB limit/);
    expect(await ctx.db.select().from(schema.imageScanFindings)).toEqual([]);
  });
});

describe("image scan API endpoints", () => {
  it("registers the requested summary-only paths and scopes", () => {
    expect(IMAGE_SCAN_ENDPOINTS.map(({ method, path, scope }) => ({ method, path, scope }))).toEqual([
      { method: "POST", path: "/projects/{projectId}/image-scan", scope: "projects:write" },
      { method: "GET", path: "/projects/{projectId}/image-scans", scope: "projects:read" },
    ]);
    expect(IMAGE_SCAN_ENDPOINTS.every((endpoint) => endpoint.untrusted)).toBe(true);
  });

  it("defaults to the current ready release tag and returns only severity counts", async () => {
    const result = await apiScanProjectImage(principal(me.id), dockerProjectId, {});
    const expectedImageRef = dockerImageTag("docker-app", (await ctx.db.select().from(schema.deployments).where(eq(schema.deployments.id, deploymentId)).get())!.releaseId, false, serverDiscriminator(serverId));

    expect(result).toMatchObject({
      scanned: true,
      imageRef: expectedImageRef,
      deploymentId,
      summary: { critical: 1, high: 2, medium: 1, low: 1, unknown: 2 },
    });
    expect(JSON.stringify(result)).not.toContain("raw-report-private-marker");
    expect(JSON.stringify(result)).not.toContain("reportJson");
    expect(session.exec.mock.calls.at(-1)?.[0]).toContain(`'${expectedImageRef}'`);

    const listed = await apiListProjectImageScans(principal(me.id), dockerProjectId);
    expect(listed.scans).toHaveLength(1);
    expect(listed.scans[0]).toMatchObject({ imageRef: expectedImageRef, summary: { critical: 1, high: 2 } });
    expect(JSON.stringify(listed)).not.toContain("raw-report-private-marker");
    expect(JSON.stringify(listed)).not.toContain("reportJson");
  });

  it("requires owner access for scans and scoped read access for history", async () => {
    await expect(apiScanProjectImage(principal(me.id), theirProjectId, { imageRef: "alpine:3.20" })).rejects.toMatchObject({ status: 404 });
    await expect(apiListProjectImageScans(principal(me.id, ["projects:write"]), dockerProjectId)).rejects.toMatchObject({ status: 403 });
    await expect(apiListProjectImageScans(principal(me.id), theirProjectId)).rejects.toMatchObject({ status: 404 });
    expect(session.exec).not.toHaveBeenCalled();
  });

  it("lists only the newest 50 rows", async () => {
    await ctx.db.insert(schema.imageScanFindings).values(
      Array.from({ length: 51 }, (_, index) => ({
        id: `scan-${index.toString().padStart(2, "0")}`,
        projectId: dockerProjectId,
        imageRef: `docker-app:${index}`,
        deploymentId: null,
        criticalCount: index,
        highCount: 0,
        mediumCount: 0,
        lowCount: 0,
        unknownCount: 0,
        reportJson: "private-report-json",
        scanner: "trivy",
        scannedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
      }))
    );

    const listed = await apiListProjectImageScans(principal(me.id), dockerProjectId);

    expect(listed.scans).toHaveLength(50);
    expect(listed.scans[0].id).toBe("scan-50");
    expect(listed.scans.at(-1)?.id).toBe("scan-01");
    expect(JSON.stringify(listed)).not.toContain("private-report-json");
  });
});
