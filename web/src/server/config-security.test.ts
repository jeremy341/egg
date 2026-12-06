import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { upsertUser } from "@/server/auth/session";
import {
  entropyPerChar,
  listProjectConfigFindings,
  refreshConfigSecurityForProject,
  reviewConfig,
  scanProjectConfigSecurity,
  type ConfigScanInput,
} from "@/server/config-security";
import { schema } from "@/server/db";
import { createProject, updateProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

// The value planted in a start command. It must never appear in a finding.
const PLANTED = "Zx9pQ2vR7wK4mT8cN3jXq5bY";

const base: ConfigScanInput = {
  installCommand: null,
  buildCommand: null,
  startCommand: null,
  prebuiltImage: null,
  statusKey: null,
  homepageFeed: false,
  buildCacheEnabled: false,
};

const inputWithPrebuiltImage = (prebuiltImage: string | null): ConfigScanInput => ({ ...base, prebuiltImage });

describe("reviewConfig", () => {
  it("passes a clean configuration with nothing to report", () => {
    expect(reviewConfig(base)).toEqual([]);
  });

  it.each([
    { name: "latest", reference: "registry.example.com/acme/api:latest" },
    { name: "latest case-insensitively", reference: "registry.example.com/acme/api:LaTeSt" },
    { name: "main", reference: "registry.example.com/acme/api:main" },
    { name: "master", reference: "registry.example.com/acme/api:master" },
    { name: "dev", reference: "registry.example.com/acme/api:dev" },
    { name: "nightly", reference: "registry.example.com/acme/api:nightly" },
    { name: "an omitted tag", reference: "registry.example.com/acme/api" },
    { name: "an omitted tag after a registry port", reference: "registry.example.com:5000/acme/api" },
    { name: "a mutable tag after a registry port", reference: "registry.example.com:5000/acme/api:nightly" },
  ])("flags a mutable prebuilt image tag: $name", ({ reference }) => {
    const drafts = reviewConfig(inputWithPrebuiltImage(reference));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      kind: "mutable_image_tag",
      fingerprint: "prebuilt_image_tag",
      severity: "medium",
    });
    expect(drafts[0].detail).toContain("prebuilt image");
    expect(drafts[0].detail).toContain("silently run different bytes");
    expect(drafts[0].detail).toContain("specific version tag or digest");
    expect(drafts[0].detail).not.toContain("registry.example.com");
  });

  it.each([
    { name: "a version tag", reference: "registry.example.com/acme/api:v1.2.3" },
    { name: "a digest", reference: `registry.example.com/acme/api@sha256:${"a".repeat(64)}` },
    { name: "a tag pinned by a digest", reference: `registry.example.com/acme/api:latest@sha256:${"b".repeat(64)}` },
  ])("does not flag a pinned image reference: $name", ({ reference }) => {
    expect(reviewConfig(inputWithPrebuiltImage(reference))).toEqual([]);
  });

  it("places mutable image tag findings between high and low findings", () => {
    const drafts = reviewConfig({
      ...inputWithPrebuiltImage("registry.example.com/acme/api:dev"),
      startCommand: `x --password=${PLANTED}`,
      statusKey: "s3cr3t",
      homepageFeed: true,
      buildCacheEnabled: true,
    });
    expect(drafts.map(({ kind, severity }) => [kind, severity])).toEqual([
      ["plaintext_secret", "high"],
      ["mutable_image_tag", "medium"],
      ["public_exposure", "low"],
      ["public_exposure", "low"],
      ["cache_privacy", "low"],
    ]);
  });

  it("flags a known token format in a command without quoting it back", () => {
    const drafts = reviewConfig({ ...base, startCommand: `node server.js --api-token=ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2"}` });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      kind: "plaintext_secret",
      severity: "high",
      fingerprint: "startCommand:0",
    });
    expect(drafts[0].detail).toContain("startCommand");
    expect(drafts[0].detail).toContain("GitHub token");
    expect(drafts[0].detail).not.toContain("ghp_");
    expect(drafts[0].detail).not.toContain("A1b2C3d4E5f6G7h8I9j0K1l2");
  });

  it("flags a credential-named option with a random value", () => {
    const drafts = reviewConfig({ ...base, buildCommand: `npm run build -- --api-key=${PLANTED}` });
    expect(drafts).toHaveLength(1);
    expect(drafts[0].kind).toBe("plaintext_secret");
    expect(drafts[0].fingerprint).toBe("buildCommand:0");
    expect(drafts[0].detail).toContain('--api-key');
    expect(drafts[0].detail).not.toContain(PLANTED);
  });

  it("flags an environment-assignment style credential in a start command", () => {
    const drafts = reviewConfig({ ...base, startCommand: `SERVICE_TOKEN=${PLANTED} node server.js` });
    expect(drafts).toHaveLength(1);
    expect(drafts[0].detail).toContain("SERVICE_TOKEN");
    expect(drafts[0].detail).not.toContain(PLANTED);
  });

  it("flags a URL with an embedded password", () => {
    const drafts = reviewConfig({ ...base, installCommand: "git clone https://build:S3cretPassw0rd@example.com/acme/app.git" });
    expect(drafts).toHaveLength(1);
    expect(drafts[0].fingerprint).toBe("installCommand:0");
    expect(drafts[0].detail).toContain("URL with an embedded password");
    expect(drafts[0].detail).not.toContain("S3cretPassw0rd");
  });

  it("does not flag shell variable references or placeholders", () => {
    const input: ConfigScanInput = {
      ...base,
      startCommand: "node server.js --api-key=$MY_API_KEY --secret=${VAULT_SECRET} --token=<your-token>",
    };
    expect(reviewConfig(input)).toEqual([]);
  });

  it("does not flag short or low-entropy values", () => {
    const input: ConfigScanInput = {
      ...base,
      startCommand: "node server.js --password=changeme --token=abc",
    };
    expect(reviewConfig(input)).toEqual([]);
  });

  it("does not flag lookalike option names", () => {
    const input: ConfigScanInput = {
      ...base,
      startCommand: "node server.js --api-keyfile=./keys/server.pem --tokenfile=/run/tokens",
    };
    expect(reviewConfig(input)).toEqual([]);
  });

  it("gives each credential in one command its own fingerprint", () => {
    const drafts = reviewConfig({
      ...base,
      startCommand: `node server.js --api-key=${PLANTED} --secret=${PLANTED.slice(0, 16)}x9Qz`,
    });
    expect(drafts).toHaveLength(2);
    expect(drafts.map((d) => d.fingerprint)).toEqual(["startCommand:0", "startCommand:1"]);
  });

  it("reports public surfaces and the download cache as low findings", () => {
    const drafts = reviewConfig({ ...base, statusKey: "s3cr3t", homepageFeed: true, buildCacheEnabled: true });
    expect(drafts.map((d) => [d.kind, d.fingerprint, d.severity])).toEqual([
      ["public_exposure", "status_page", "low"],
      ["public_exposure", "homepage_feed", "low"],
      ["cache_privacy", "download_cache", "low"],
    ]);
  });

  it("puts high-severity findings before informational ones", () => {
    const drafts = reviewConfig({ ...base, statusKey: "s3cr3t", startCommand: `x --password=${PLANTED}` });
    expect(drafts[0].kind).toBe("plaintext_secret");
    expect(drafts[1].kind).toBe("public_exposure");
  });
});

describe("entropyPerChar", () => {
  it("scores repetition as zero and mixed text as high", () => {
    expect(entropyPerChar("aaaaaaaa")).toBe(0);
    expect(entropyPerChar(PLANTED)).toBeGreaterThan(4);
    expect(entropyPerChar("changeme")).toBeLessThan(3);
  });
});

describe("scanProjectConfigSecurity", () => {
  let ctx: Awaited<ReturnType<typeof useFreshDb>>;
  let me: { id: string };
  let projectId: string;

  beforeAll(async () => {
    ctx = await useFreshDb();
    me = await upsertUser({ id: "s1", name: "Sam", email: null, slackId: null });
    const serverId = (await createServer(me.id, "sam-config")).id;
    projectId = (
      await createProject(me.id, {
        serverId,
        name: "App",
        slug: "app",
        repoUrl: "https://github.com/sam/app.git",
        runtime: "node",
        port: 3000,
      })
    ).id;
  });
  afterAll(async () => {
    await ctx.cleanup();
  });

  it("reports nothing for a clean project", async () => {
    const result = await scanProjectConfigSecurity(projectId);
    expect(result.findings).toEqual([]);
    expect(result.projectId).toBe(projectId);
  });

  it("scans a Compose prebuilt image and reuses its finding on re-scan", async () => {
    const prebuiltProject = await createProject(me.id, {
      serverId: (await createServer(me.id, "sam-prebuilt-security")).id,
      name: "Prebuilt",
      slug: "prebuilt-security",
      runtime: "node",
      deploymentMode: "compose",
      prebuiltImage: "registry.example.com/acme/api:dev",
      port: 3001,
    });

    const first = await scanProjectConfigSecurity(prebuiltProject.id);
    expect(first.findings).toHaveLength(1);
    expect(first.findings[0]).toMatchObject({
      kind: "mutable_image_tag",
      fingerprint: "prebuilt_image_tag",
      severity: "medium",
      status: "open",
    });

    const second = await scanProjectConfigSecurity(prebuiltProject.id);
    expect(second.findings).toHaveLength(1);
    expect(second.findings[0].id).toBe(first.findings[0].id);
  });

  it("opens a finding when the settings change to an unsafe command", async () => {
    await updateProject(me.id, projectId, { startCommand: `node server.js --api-key=${PLANTED}` });
    const open = await listProjectConfigFindings(projectId);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: "plaintext_secret", fingerprint: "startCommand:0", status: "open" });
    expect(open[0].detail).not.toContain(PLANTED);
    // The wiring already refreshed; a manual scan must not duplicate the row.
    const again = await scanProjectConfigSecurity(projectId);
    expect(again.findings).toHaveLength(1);
    expect(again.findings[0].id).toBe(open[0].id);
  });

  it("resolves a finding when the settings stop producing it, and reopens it when it returns", async () => {
    await updateProject(me.id, projectId, { startCommand: null });
    expect(await listProjectConfigFindings(projectId)).toEqual([]);
    const rows = await ctx.db.select().from(schema.configSecurityFindings).where(eq(schema.configSecurityFindings.projectId, projectId));
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("resolved");
    expect(rows[0].resolvedAt).not.toBeNull();

    await updateProject(me.id, projectId, { startCommand: `node server.js --api-key=${PLANTED}` });
    const reopened = await listProjectConfigFindings(projectId);
    expect(reopened).toHaveLength(1);
    expect(reopened[0].id).toBe(rows[0].id);
    expect(reopened[0].status).toBe("open");
    expect(reopened[0].firstSeenAt).toEqual(rows[0].firstSeenAt);
  });

  it("keeps the wiring quiet when the scan fails", async () => {
    await expect(refreshConfigSecurityForProject("no-such-project")).resolves.toBeUndefined();
  });

  it("refuses to scan an unknown project", async () => {
    await expect(scanProjectConfigSecurity("no-such-project")).rejects.toMatchObject({ status: 404 });
  });
});
