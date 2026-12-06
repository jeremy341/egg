import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { createApiToken, SCOPES, type Scope } from "@/server/api-tokens";
import { ENDPOINTS } from "@/server/api-v1";
import { v1Route } from "@/server/api-v1-http";
import { upsertUser } from "@/server/auth/session";
import { newId, sha256Hex } from "@/server/crypto";
import { schema } from "@/server/db";
import { createNotificationDestination, setNotifications } from "@/server/notify";
import { createProject, deployBranch, revealEnvVar, setEnvVar } from "@/server/projects";
import { rateLimiter } from "@/server/rate-limit";
import { enableStatusPage } from "@/server/status-page";
import { useFreshDb } from "@/server/test/db";

// The route layer, the services and the database are real. Sign-in is replaced only so we can
// prove it is never consulted; SSH is a scripted session; DNS and the app probe are replaced
// because they would reach the network.
vi.mock("@/server/auth/current", () => ({
  getCurrentUser: vi.fn(),
  requireUser: vi.fn(),
}));
vi.mock("@/server/servers", async (original) => {
  const real = await original<typeof import("@/server/servers")>();
  return { ...real, withServerSession: vi.fn() };
});
vi.mock("node:dns", async (original) => {
  const real = await original<typeof import("node:dns")>();
  return {
    ...real,
    default: real,
    promises: { ...real.promises, resolveCname: vi.fn(), resolve4: vi.fn() },
  };
});
vi.mock("@/server/app-check", async (original) => {
  const real = await original<typeof import("@/server/app-check")>();
  return { ...real, runAppCheck: vi.fn() };
});

import { promises as dns } from "node:dns";
import { runAppCheck } from "@/server/app-check";
import { getCurrentUser } from "@/server/auth/current";
import { createServer, withServerSession } from "@/server/servers";
import { GET as listProjectsRoute, POST as createProjectRoute } from "@/app/api/v1/projects/route";
import { DELETE as deleteProjectRoute, PATCH as updateProjectRoute } from "@/app/api/v1/projects/[projectId]/route";
import { PATCH as dashboardPatchRoute } from "@/app/api/projects/[id]/route";
import { GET as getDeploymentRoute } from "@/app/api/v1/deployments/[deploymentId]/route";
import { GET as deploymentLogsRoute } from "@/app/api/v1/deployments/[deploymentId]/logs/route";
import { GET as listEnvRoute } from "@/app/api/v1/projects/[projectId]/env/route";
import { DELETE as deleteEnvRoute, PUT as setEnvRoute } from "@/app/api/v1/projects/[projectId]/env/[key]/route";
import { GET as listDomainsRoute, POST as addDomainRoute } from "@/app/api/v1/domains/route";
import { DELETE as removeDomainRoute, GET as getIngressRoute, PATCH as updateIngressRoute } from "@/app/api/v1/domains/[domainId]/route";
import { PATCH as updateDomainRoute } from "@/app/api/v1/domains/[domainId]/settings/route";
import { POST as verifyDomainRoute } from "@/app/api/v1/domains/[domainId]/verify/route";
import { DELETE as revokeHookRoute, GET as listDeployWebhookTokensRoute } from "@/app/api/v1/projects/[projectId]/hook/route";
import { GET as getDeployHookRoute } from "@/app/api/v1/projects/[projectId]/hook/status/route";
import { POST as rotateHookRoute } from "@/app/api/v1/projects/[projectId]/hook/rotate/route";
import { GET as notifyRoute } from "@/app/api/v1/projects/[projectId]/notify/route";
import { POST as notifyTestRoute } from "@/app/api/v1/projects/[projectId]/notify/test/route";
import { GET as alertsRoute } from "@/app/api/v1/projects/[projectId]/alerts/route";
import { GET as statusPageRoute } from "@/app/api/v1/projects/[projectId]/status-page/route";
import { GET as analyticsRoute } from "@/app/api/v1/projects/[projectId]/analytics/route";
import { GET as projectResourcesRoute } from "@/app/api/v1/projects/[projectId]/resources/route";
import { GET as listServersRoute } from "@/app/api/v1/servers/route";
import { GET as inventoryRoute } from "@/app/api/v1/servers/[serverId]/inventory/route";
import { GET as usageHistoryRoute } from "@/app/api/v1/servers/[serverId]/usage/history/route";
import { GET as activityRoute } from "@/app/api/v1/activity/route";
import { GET as searchLogsRoute } from "@/app/api/v1/projects/[projectId]/logs/search/route";
import { GET as logContextRoute } from "@/app/api/v1/projects/[projectId]/logs/context/route";
import { GET as projectErrorsRoute } from "@/app/api/v1/projects/[projectId]/errors/route";
import { POST as triageErrorRoute } from "@/app/api/v1/projects/[projectId]/errors/[fingerprint]/route";
import { fingerprintOf } from "@/server/error-fingerprint";
import { GET as findRoute } from "@/app/api/v1/find/route";
import { GET as githubStatusRoute } from "@/app/api/v1/github/status/route";
import { GET as diagnoseDeploymentRoute } from "@/app/api/v1/deployments/[deploymentId]/diagnosis/route";
import { GET as deploymentNextStepsRoute } from "@/app/api/v1/deployments/[deploymentId]/next-steps/route";
import { GET as listAlertRulesRoute, POST as createAlertRuleRoute } from "@/app/api/v1/projects/[projectId]/alert-rules/route";
import { DELETE as deleteAlertRuleRoute, PATCH as updateAlertRuleRoute } from "@/app/api/v1/projects/[projectId]/alert-rules/[ruleId]/route";
import { GET as getBuildCredentialsRoute, POST as createBuildCredentialsRoute, DELETE as revokeBuildCredentialsRoute } from "@/app/api/v1/projects/[projectId]/build-credentials/route";
import { GET as exportEnvPlaceholdersRoute } from "@/app/api/v1/projects/[projectId]/env/export/route";
import { GET as deploymentMetricsRoute } from "@/app/api/v1/deployments/[deploymentId]/metrics/route";
import { GET as deploymentRolloutRoute } from "@/app/api/v1/deployments/[deploymentId]/rollout/route";
import { GET as listEnvSetsRoute, POST as createEnvSetRoute } from "@/app/api/v1/env-sets/route";
import { DELETE as deleteEnvSetRoute, PATCH as updateEnvSetRoute } from "@/app/api/v1/env-sets/[setId]/route";
import { GET as listEnvSetVarsRoute } from "@/app/api/v1/env-sets/[setId]/env/route";
import { DELETE as deleteEnvSetVarRoute, PUT as setEnvSetVarRoute } from "@/app/api/v1/env-sets/[setId]/env/[key]/route";
import { GET as listGithubInstallationsRoute } from "@/app/api/v1/github/installations/route";
import { GET as listGithubReposRoute } from "@/app/api/v1/github/installations/[installationId]/repositories/route";
import { GET as listGithubBranchesRoute } from "@/app/api/v1/github/installations/[installationId]/branches/route";
import { GET as listScheduledJobsRoute, POST as createScheduledJobRoute } from "@/app/api/v1/projects/[projectId]/jobs/route";
import { PATCH as updateScheduledJobRoute } from "@/app/api/v1/projects/[projectId]/jobs/[jobId]/route";
import { GET as scheduledJobLogsRoute } from "@/app/api/v1/projects/[projectId]/jobs/[jobId]/logs/route";
import { GET as scheduledJobRunsRoute } from "@/app/api/v1/projects/[projectId]/jobs/[jobId]/runs/route";
import { GET as scheduledJobRunRoute } from "@/app/api/v1/projects/[projectId]/jobs/[jobId]/runs/[runId]/route";
import { GET as scheduledJobRunLogsRoute } from "@/app/api/v1/projects/[projectId]/jobs/[jobId]/runs/[runId]/logs/route";
import { POST as runScheduledJobRoute } from "@/app/api/v1/projects/[projectId]/jobs/[jobId]/run/route";
import { POST as cancelScheduledJobRoute } from "@/app/api/v1/projects/[projectId]/jobs/[jobId]/cancel/route";
import { POST as cancelScheduledJobRunRoute } from "@/app/api/v1/projects/[projectId]/jobs/[jobId]/runs/[runId]/cancel/route";
import { GET as getServiceStatusRoute } from "@/app/api/v1/projects/[projectId]/status/route";
import { GET as resourceOverviewRoute } from "@/app/api/v1/resources/overview/route";
import { GET as projectUsageRoute } from "@/app/api/v1/projects/[projectId]/usage/route";
import { GET as projectUsageRecommendationsRoute } from "@/app/api/v1/projects/[projectId]/usage/recommendations/route";
import { GET as listProjectContainersRoute } from "@/app/api/v1/projects/[projectId]/containers/route";
import { GET as listContainersRoute } from "@/app/api/v1/projects/[projectId]/compose-containers/route";
import { GET as workloadHealthRoute } from "@/app/api/v1/projects/[projectId]/workloads/[service]/health/route";
import { GET as workloadLogsRoute } from "@/app/api/v1/projects/[projectId]/workloads/[service]/logs/route";
import { POST as scoreImportRoute } from "@/app/api/v1/projects/import-score/route";
import { GET as listRegistryCredentialsRoute } from "@/app/api/v1/projects/[projectId]/registry-credentials/route";
import { DELETE as deleteRegistryCredentialRoute, PUT as setRegistryCredentialRoute } from "@/app/api/v1/projects/[projectId]/registry-credentials/[registry]/route";
import { GET as listSecurityFindingsRoute } from "@/app/api/v1/projects/[projectId]/security/route";
import { POST as scanSecurityFindingsRoute } from "@/app/api/v1/projects/[projectId]/security/scan/route";
import { GET as getResourceLimitsRoute, PUT as setResourceLimitsRoute } from "@/app/api/v1/projects/[projectId]/resource-limits/route";
import { GET as listCrashEventsRoute } from "@/app/api/v1/projects/[projectId]/crash-events/route";
import { GET as crashEventRoute } from "@/app/api/v1/projects/[projectId]/crash-events/[groupId]/route";
import { GET as listNotificationDestinationsRoute, POST as createNotificationDestinationRoute } from "@/app/api/v1/notification-destinations/route";
import { DELETE as deleteNotificationDestinationRoute, PATCH as updateNotificationDestinationRoute } from "@/app/api/v1/notification-destinations/[destinationId]/route";
import { POST as testNotificationDestinationRoute } from "@/app/api/v1/notification-destinations/[destinationId]/test/route";
import { POST as replayNotificationDestinationRoute } from "@/app/api/v1/notification-destinations/[destinationId]/replay/route";
import { GET as listProjectNotificationDestinationsRoute } from "@/app/api/v1/projects/[projectId]/notification-destinations/route";
import { DELETE as removeProjectNotificationDestinationRoute, PUT as setProjectNotificationDestinationRoute } from "@/app/api/v1/projects/[projectId]/notification-destinations/[destinationId]/route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let me: { id: string };
let other: { id: string };
let myServerId: string;
let theirServerId: string;
let projectId: string;
let theirProjectId: string;
let deploymentId: string;
let theirDeploymentId: string;
let errorFingerprint: string;
let domainId: string;
let theirDomainId: string;
let myDestinationId: string;
let theirDestinationId: string;

// Values that must never come back in any response.
const ENV_SECRET = "env-secret-value-7f3a9c1d";
const NOTIFY_URL = "https://discord.com/api/webhooks/123456789012345678/AbC-dEf_SECRETWEBHOOKTOKEN99";
const NOTIFY_SECRET = "SECRETWEBHOOKTOKEN99";
// Planted straight into the audit log by a test, to prove the activity endpoint filters it.
const PLANTED_URL = "https://hooks.slack.com/services/T000AAA/B000BBB/PLANTEDWEBHOOKSECRET";
const EXEC_SECRET = "--api-key=sk_live_EXECSTARTSECRET";

const session = { script: vi.fn() };
let scriptReply: (command: string) => { code: number; stdout?: string; stderr?: string } = () => ({ code: 0, stdout: "" });

/** Every response body text, to sweep for secrets at the end. */
const bodies: string[] = [];
const issued: string[] = [];
/** Deploy hook URLs the rotate calls returned: shown once, and nowhere else. */
const hookUrlsSeen: string[] = [];

type Handler = (req: NextRequest, c: { params: Promise<Record<string, string>> }) => Promise<Response>;
type Minted = { secret: string; id: string };
const mint = async (scopes: Scope[], userId = me.id): Promise<Minted> => {
  const made = await createApiToken(userId, { name: "t", scopes, expiresInDays: 7 });
  issued.push(made.secret);
  return { secret: made.secret, id: made.token.id };
};
const ALL: Scope[] = [...SCOPES];
const token = async (scopes: Scope[] = ALL) => (await mint(scopes)).secret;

const req = (path: string, init: { method?: string; secret?: string | null; body?: unknown } = {}) => {
  const headers: Record<string, string> = {};
  if (init.secret) headers.authorization = `Bearer ${init.secret}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return new NextRequest(`http://localhost:3000/api/v1${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
  });
};
const run = async (h: Handler, request: NextRequest, params: Record<string, string> = {}) => {
  const res = await h(request, { params: Promise.resolve(params) });
  bodies.push(await res.clone().text());
  return res;
};
const errorOf = async (res: Response) => {
  const body = await res.json();
  return { status: res.status, code: body.error?.code as string, message: body.error?.message as string };
};
const sshWasUsed = () => vi.mocked(withServerSession).mock.calls.length > 0;

const table = async (name: "projects" | "envVars" | "domains" | "auditLog" | "deployments") =>
  (await ctx.db.select().from(schema[name])).length;
const counts = async () => ({
  projects: await table("projects"),
  envVars: await table("envVars"),
  domains: await table("domains"),
  // Minting a token is itself audited; only changes made through the API count here.
  audit: (await ctx.db.select().from(schema.auditLog)).filter((r) => !r.action.startsWith("token.")).length,
  deployments: await table("deployments"),
});
const auditRows = async (action: string) =>
  (await ctx.db.select().from(schema.auditLog).where(and(eq(schema.auditLog.userId, me.id), eq(schema.auditLog.action, action)))).map((r) => ({
    ...r,
    meta: r.meta ? (JSON.parse(r.meta) as Record<string, unknown>) : null,
  }));

const INVENTORY = [
  "home=/home/sam",
  "unit_dir=/etc/systemd/system",
  "has_systemctl=1",
  "disk_total_mb=10240",
  "disk_used_mb=4096",
  ["UNIT", "egg-app.service", "loaded", "active", "running", "4242", "/etc/systemd/system/egg-app.service", "/system.slice/egg-app.service", `/usr/bin/node server.js ${EXEC_SECRET}`].join("\t"),
  ["UNIT", "egg-ghost.service", "loaded", "failed", "failed", "0", "/etc/systemd/system/egg-ghost.service", "", ""].join("\t"),
  ["DIR", "app", "2048", "0"].join("\t"),
  ["DIR", "ghost", "100", "0"].join("\t"),
  "ports_format=none",
  "END=1",
].join("\n") + "\n";

beforeAll(async () => {
  ctx = await useFreshDb();
  me = await upsertUser({ id: "x1", name: "Sam", email: null, slackId: null });
  other = await upsertUser({ id: "x2", name: "Kim", email: null, slackId: null });
  const base = { repoUrl: "https://github.com/sam/app.git", runtime: "node" as const };
  myServerId = (await createServer(me.id, "sam-more")).id;
  theirServerId = (await createServer(other.id, "kim-more")).id;
  projectId = (await createProject(me.id, { ...base, serverId: myServerId, name: "App", slug: "app", port: 3000 })).id;
  theirProjectId = (await createProject(other.id, { ...base, serverId: theirServerId, name: "Theirs", slug: "theirs", port: 3001 })).id;
  deploymentId = (await deployBranch(me.id, projectId)).id;
  theirDeploymentId = (await deployBranch(other.id, theirProjectId)).id;
  errorFingerprint = fingerprintOf("TypeError: Sample failure", "src/app.js");
  await ctx.db.insert(schema.analyticsErrors).values({
    projectId,
    at: new Date(),
    message: "TypeError: Sample failure",
    file: "src/app.js",
    line: 3,
  });
  domainId = newId();
  theirDomainId = newId();
  await ctx.db.insert(schema.domains).values([
    { id: domainId, userId: me.id, serverId: myServerId, projectId, domain: "app.example.com", port: 3000, status: "pending", createdAt: new Date(), updatedAt: new Date() },
    { id: theirDomainId, userId: other.id, serverId: theirServerId, projectId: theirProjectId, domain: "theirs.example.com", port: 3001, status: "pending", createdAt: new Date(), updatedAt: new Date() },
  ]);
  // Secrets that exist in the database and must stay there.
  await setEnvVar(me.id, projectId, { key: "API_KEY", value: ENV_SECRET, target: "production" });
  await setEnvVar(other.id, theirProjectId, { key: "THEIR_KEY", value: "their-secret-value", target: "all" });
  await setNotifications(me.id, projectId, { url: NOTIFY_URL, on: "failures" });
  myDestinationId = (await createNotificationDestination(me.id, {
    name: "Replay destination",
    kind: "webhook",
    url: "https://example.com/hook",
  })).id;
  theirDestinationId = (await createNotificationDestination(other.id, {
    name: "Other replay destination",
    kind: "webhook",
    url: "https://example.com/other-hook",
  })).id;
  await ctx.db.insert(schema.deploymentLogs).values([
    { deploymentId, at: new Date(Date.now() - 3000), level: "info", message: "Cloning" },
    { deploymentId, at: new Date(Date.now() - 2000), level: "warn", message: "Slow install" },
    { deploymentId, at: new Date(Date.now() - 1000), level: "error", message: "Build failed" },
  ]);
  await ctx.db.insert(schema.alertEvents).values({
    id: newId(),
    projectId,
    type: "down",
    message: "App is not answering",
    firedAt: new Date(),
    muted: false,
  });
  const now = Date.now();
  await ctx.db.insert(schema.usageSamples).values(
    [0, 1, 2, 3].map((i) => ({
      serverId: myServerId,
      at: new Date(now - i * 600_000),
      cpuLoad: 0.5,
      cpus: 2,
      memUsedMb: 512,
      memTotalMb: 2048,
      diskUsedMb: 1000,
      diskTotalMb: 10000,
    }))
  );
  await ctx.db.insert(schema.projectSamples).values(
    [0, 1, 2].map((i) => ({ projectId, at: new Date(now - i * 600_000), memMb: 100 + i, cpuPercent: 5 + i, cpuNs: 1, restarts: 1 }))
  );
  await ctx.db.insert(schema.pageviews).values([
    { projectId, at: new Date(), path: "/", referrer: "news.example.org", visitor: "v1" },
    { projectId, at: new Date(), path: "/", referrer: null, visitor: "v2" },
    { projectId, at: new Date(), path: "/about", referrer: "news.example.org", visitor: "v1" },
  ]);
});
afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(async () => {
  // Each test mints its own tokens; start from none so the per-user cap is never hit.
  await ctx.db.delete(schema.apiTokens);
  rateLimiter().clear();
  scriptReply = () => ({ code: 0, stdout: "" });
  session.script.mockReset();
  session.script.mockImplementation(async (command: string) => {
    const r = scriptReply(command);
    return { code: r.code, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  });
  vi.mocked(withServerSession).mockReset();
  vi.mocked(withServerSession).mockImplementation(async (_s, fn) => fn(session as never));
  vi.mocked(getCurrentUser).mockReset();
  vi.mocked(getCurrentUser).mockResolvedValue({ id: me.id, name: "Sam" } as never);
  vi.mocked(dns.resolveCname).mockReset();
  vi.mocked(dns.resolve4).mockReset();
  vi.mocked(runAppCheck).mockReset();
});

// --------------------------------------------------------------- the table

type Ids = { projectId: string; deploymentId: string; serverId: string; domainId: string; destinationId: string };
type Spec = {
  scope: Scope;
  handler: Handler;
  method: string;
  path: (i: Ids) => string;
  params: (i: Ids) => Record<string, string>;
  body?: (i: Ids) => unknown;
  query?: (i: Ids) => string;
  /** The call should be refused (404) when the ids belong to someone else. */
  owned?: boolean;
};

const SAMPLE_JOB_ID = "11111111-1111-4111-8111-111111111111";
const SAMPLE_RUN_ID = "11111111111141118111111111111111";
const SAMPLE_SET_ID = "22222222-2222-4222-8222-222222222222";
const SAMPLE_RULE_ID = "33333333-3333-4333-8333-333333333333";
const SAMPLE_DESTINATION_ID = "44444444-4444-4444-8444-444444444444";
const SAMPLE_STATUS_COLLECTION_ID = "55555555-5555-4555-8555-555555555555";

const mine: Ids = { get projectId() { return projectId; }, get deploymentId() { return deploymentId; }, get serverId() { return myServerId; }, get domainId() { return domainId; }, get destinationId() { return myDestinationId; } };
const theirs: Ids = { get projectId() { return theirProjectId; }, get deploymentId() { return theirDeploymentId; }, get serverId() { return theirServerId; }, get domainId() { return theirDomainId; }, get destinationId() { return theirDestinationId; } };

const proj = (suffix: string) => (i: Ids) => `/projects/${i.projectId}${suffix}`;
const projParams = (i: Ids) => ({ projectId: i.projectId });

const SPECS: Record<string, Spec> = {
  find: { scope: "projects:read", handler: findRoute, method: "GET", path: () => "/find", params: () => ({}) },
  get_github_status: { scope: "projects:read", handler: githubStatusRoute, method: "GET", path: () => "/github/status", params: () => ({}) },
  diagnose_deployment: {
    scope: "deployments:read", handler: diagnoseDeploymentRoute, method: "GET",
    path: (i) => `/deployments/${i.deploymentId}/diagnosis`, params: (i) => ({ deploymentId: i.deploymentId }), owned: true,
  },
  get_deployment_next_steps: {
    scope: "projects:read", handler: deploymentNextStepsRoute, method: "GET",
    path: (i) => `/deployments/${i.deploymentId}/next-steps`, params: (i) => ({ deploymentId: i.deploymentId }), owned: true,
  },
  list_project_templates: { scope: "projects:read", handler: v1Route("list_project_templates"), method: "GET", path: () => "/templates", params: () => ({}) },
  create_project_from_template: {
    scope: "projects:write", handler: v1Route("create_project_from_template"), method: "POST", path: () => "/projects/from-template", params: () => ({}),
    body: (i) => ({ template: "static-vite", serverId: i.serverId }),
  },
  create_project: {
    scope: "projects:write", handler: createProjectRoute, method: "POST", path: () => "/projects", params: () => ({}),
    body: (i) => ({ serverId: i.serverId, name: "Fresh", repoUrl: "https://github.com/sam/fresh.git", runtime: "node", port: 3900 }),
    owned: true,
  },
  update_project: { scope: "projects:write", handler: updateProjectRoute, method: "PATCH", path: proj(""), params: projParams, body: () => ({ healthPath: "/up" }), owned: true },
  delete_project: {
    scope: "projects:write", handler: deleteProjectRoute, method: "DELETE", path: proj(""), params: projParams,
    body: (i) => ({ confirmName: i.projectId === projectId ? "App" : "Theirs" }), owned: true,
  },
  get_deployment: { scope: "deployments:read", handler: getDeploymentRoute, method: "GET", path: (i) => `/deployments/${i.deploymentId}`, params: (i) => ({ deploymentId: i.deploymentId }), owned: true },
  get_deployment_logs: { scope: "deployments:read", handler: deploymentLogsRoute, method: "GET", path: (i) => `/deployments/${i.deploymentId}/logs`, params: (i) => ({ deploymentId: i.deploymentId }), owned: true },
  search_logs: { scope: "logs:read", handler: searchLogsRoute, method: "GET", path: proj("/logs/search"), params: projParams, owned: true },
  get_log_context: { scope: "logs:read", handler: logContextRoute, method: "GET", path: proj("/logs/context"), params: projParams, query: () => "?at=1795514400000", owned: true },
  list_deployment_errors: { scope: "analytics:read", handler: projectErrorsRoute, method: "GET", path: proj("/errors"), params: projParams, owned: true },
  triage_deployment_error: { scope: "projects:write", handler: triageErrorRoute, method: "POST", path: (i) => `/projects/${i.projectId}/errors/${errorFingerprint}`, params: (i) => ({ projectId: i.projectId, fingerprint: errorFingerprint }), body: () => ({ action: "assign", assigneeId: null }), owned: true },
  list_env_vars: { scope: "env:read", handler: listEnvRoute, method: "GET", path: proj("/env"), params: projParams, owned: true },
  set_env_var: { scope: "env:write", handler: setEnvRoute, method: "PUT", path: proj("/env/NEW_KEY"), params: (i) => ({ projectId: i.projectId, key: "NEW_KEY" }), body: () => ({ value: "x" }), owned: true },
  delete_env_var: {
    scope: "env:write", handler: deleteEnvRoute, method: "DELETE", path: proj("/env/API_KEY"),
    params: (i) => ({ projectId: i.projectId, key: "API_KEY" }), body: () => ({ confirmName: "API_KEY" }), owned: true,
  },
  add_domain: {
    scope: "domains:write", handler: addDomainRoute, method: "POST", path: () => "/domains", params: () => ({}),
    body: (i) => ({ serverId: i.serverId, domain: "new.example.com", port: 3000, projectId: i.projectId }), owned: true,
  },
  get_ingress: { scope: "domains:read", handler: getIngressRoute, method: "GET", path: (i) => `/domains/${i.domainId}`, params: (i) => ({ domainId: i.domainId }), owned: true },
  update_ingress: { scope: "domains:write", handler: updateIngressRoute, method: "PATCH", path: (i) => `/domains/${i.domainId}`, params: (i) => ({ domainId: i.domainId }), body: () => ({ port: 3001 }), owned: true },
  verify_domain: { scope: "domains:write", handler: verifyDomainRoute, method: "POST", path: (i) => `/domains/${i.domainId}/verify`, params: (i) => ({ domainId: i.domainId }), owned: true },
  update_domain: { scope: "domains:write", handler: updateDomainRoute, method: "PATCH", path: (i) => `/domains/${i.domainId}/settings`, params: (i) => ({ domainId: i.domainId }), body: () => ({ port: 3001 }), owned: true },
  remove_domain: { scope: "domains:write", handler: removeDomainRoute, method: "DELETE", path: (i) => `/domains/${i.domainId}`, params: (i) => ({ domainId: i.domainId }), owned: true },
  rotate_deploy_hook: {
    scope: "deployments:write", handler: rotateHookRoute, method: "POST", path: proj("/hook/rotate"), params: projParams,
    body: (i) => ({ confirmName: i.projectId === projectId ? "App" : "Theirs" }), owned: true,
  },
  revoke_deploy_hook: {
    scope: "deployments:write", handler: revokeHookRoute, method: "DELETE", path: proj("/hook"), params: projParams,
    body: (i) => ({ confirmName: i.projectId === projectId ? "App" : "Theirs" }), owned: true,
  },
  list_deploy_webhook_tokens: { scope: "deployments:read", handler: listDeployWebhookTokensRoute, method: "GET", path: proj("/hook"), params: projParams, owned: true },
  get_notifications: { scope: "notifications:read", handler: notifyRoute, method: "GET", path: proj("/notify"), params: projParams, owned: true },
  test_notification: { scope: "notifications:read", handler: notifyTestRoute, method: "POST", path: proj("/notify/test"), params: projParams, owned: true },
  get_alerts: { scope: "alerts:read", handler: alertsRoute, method: "GET", path: proj("/alerts"), params: projParams, owned: true },
  get_status_page: { scope: "projects:read", handler: statusPageRoute, method: "GET", path: proj("/status-page"), params: projParams, owned: true },
  create_status_collection: { scope: "projects:write", handler: v1Route("create_status_collection"), method: "POST", path: () => "/status-collections", params: () => ({}), body: () => ({ name: "Status", projectIds: [] }) },
  list_status_collections: { scope: "projects:read", handler: v1Route("list_status_collections"), method: "GET", path: () => "/status-collections", params: () => ({}) },
  update_status_collection: { scope: "projects:write", handler: v1Route("update_status_collection"), method: "PATCH", path: () => `/status-collections/${SAMPLE_STATUS_COLLECTION_ID}`, params: () => ({ id: SAMPLE_STATUS_COLLECTION_ID }), body: () => ({ name: "Updated status" }), owned: true },
  delete_status_collection: { scope: "projects:write", handler: v1Route("delete_status_collection"), method: "DELETE", path: () => `/status-collections/${SAMPLE_STATUS_COLLECTION_ID}`, params: () => ({ id: SAMPLE_STATUS_COLLECTION_ID }), owned: true },
  get_analytics: { scope: "analytics:read", handler: analyticsRoute, method: "GET", path: proj("/analytics"), params: projParams, owned: true },
  get_resource_history: { scope: "resources:read", handler: usageHistoryRoute, method: "GET", path: (i) => `/servers/${i.serverId}/usage/history`, params: (i) => ({ serverId: i.serverId }), owned: true },
  get_project_resources: { scope: "resources:read", handler: projectResourcesRoute, method: "GET", path: proj("/resources"), params: projParams, owned: true },
  list_servers: { scope: "container:read", handler: listServersRoute, method: "GET", path: () => "/servers", params: () => ({}) },
  get_instance_flags: { scope: "projects:read", handler: v1Route("get_instance_flags"), method: "GET", path: () => "/instance-flags", params: () => ({}) },
  set_instance_flag: { scope: "projects:write", handler: v1Route("set_instance_flag"), method: "PUT", path: () => "/instance-flags", params: () => ({}), body: () => ({ key: "announcement", value: "" }) },
  get_smtp_settings: { scope: "projects:read", handler: v1Route("get_smtp_settings"), method: "GET", path: () => "/smtp", params: () => ({}) },
  save_smtp_settings: { scope: "projects:write", handler: v1Route("save_smtp_settings"), method: "PUT", path: () => "/smtp", params: () => ({}), body: () => ({ host: "smtp.example.com", port: 587, username: null, fromAddress: "noreply@example.com", secure: false }) },
  get_container_inventory: { scope: "container:read", handler: inventoryRoute, method: "GET", path: (i) => `/servers/${i.serverId}/inventory`, params: (i) => ({ serverId: i.serverId }), owned: true },
  get_activity: { scope: "activity:read", handler: activityRoute, method: "GET", path: () => "/activity", params: () => ({}) },
  list_alert_rules: { scope: "alerts:read", handler: listAlertRulesRoute, method: "GET", path: proj("/alert-rules"), params: projParams, owned: true },
  create_alert_rule: { scope: "alerts:write", handler: createAlertRuleRoute, method: "POST", path: proj("/alert-rules"), params: projParams, body: () => ({ name: "CPU", metric: "cpu", threshold: 80, holdSeconds: 0, resolveSeconds: 0 }), owned: true },
  update_alert_rule: { scope: "alerts:write", handler: updateAlertRuleRoute, method: "PATCH", path: (i) => `/projects/${i.projectId}/alert-rules/${SAMPLE_RULE_ID}`, params: (i) => ({ projectId: i.projectId, ruleId: SAMPLE_RULE_ID }), body: () => ({ threshold: 90 }), owned: true },
  delete_alert_rule: { scope: "alerts:write", handler: deleteAlertRuleRoute, method: "DELETE", path: (i) => `/projects/${i.projectId}/alert-rules/${SAMPLE_RULE_ID}`, params: (i) => ({ projectId: i.projectId, ruleId: SAMPLE_RULE_ID }), owned: true },
  create_build_credentials: { scope: "deployments:write", handler: createBuildCredentialsRoute, method: "POST", path: proj("/build-credentials"), params: projParams, owned: true },
  get_build_credentials: { scope: "deployments:read", handler: getBuildCredentialsRoute, method: "GET", path: proj("/build-credentials"), params: projParams, owned: true },
  revoke_build_credentials: { scope: "deployments:write", handler: revokeBuildCredentialsRoute, method: "DELETE", path: proj("/build-credentials"), params: projParams, owned: true },
  export_env_placeholders: { scope: "env:read", handler: exportEnvPlaceholdersRoute, method: "GET", path: proj("/env/export"), params: projParams, owned: true },
  get_deploy_hook: { scope: "deployments:read", handler: getDeployHookRoute, method: "GET", path: proj("/hook/status"), params: projParams, owned: true },
  get_deployment_metrics: { scope: "deployments:read", handler: deploymentMetricsRoute, method: "GET", path: (i) => `/deployments/${i.deploymentId}/metrics`, params: (i) => ({ deploymentId: i.deploymentId }), owned: true },
  get_deployment_rollout: { scope: "deployments:read", handler: deploymentRolloutRoute, method: "GET", path: (i) => `/deployments/${i.deploymentId}/rollout`, params: (i) => ({ deploymentId: i.deploymentId }), owned: true },
  get_project_usage: { scope: "resources:read", handler: projectUsageRoute, method: "GET", path: proj("/usage"), params: projParams, owned: true },
  get_usage: { scope: "resources:read", handler: v1Route("get_usage"), method: "GET", path: () => "/usage", params: () => ({}), owned: false },
  get_project_usage_recommendations: { scope: "resources:read", handler: projectUsageRecommendationsRoute, method: "GET", path: proj("/usage/recommendations"), params: projParams, owned: true },
  get_project_resource_limits: { scope: "projects:read", handler: getResourceLimitsRoute, method: "GET", path: proj("/resource-limits"), params: projParams, owned: true },
  set_project_resource_limits: { scope: "projects:write", handler: setResourceLimitsRoute, method: "PUT", path: proj("/resource-limits"), params: projParams, body: () => ({ cpuCores: 1.5, memoryLimitMb: 1024 }), owned: true },
  get_resource_overview: { scope: "resources:read", handler: resourceOverviewRoute, method: "GET", path: () => "/resources/overview", params: () => ({}) },
  get_service_status: { scope: "resources:read", handler: getServiceStatusRoute, method: "GET", path: proj("/status"), params: projParams, owned: true },
  get_crash_event: { scope: "logs:read", handler: crashEventRoute, method: "GET", path: (i) => `/projects/${i.projectId}/crash-events/SAMPLE`, params: (i) => ({ projectId: i.projectId, groupId: "SAMPLE" }), owned: true },
  list_crash_events: { scope: "logs:read", handler: listCrashEventsRoute, method: "GET", path: proj("/crash-events"), params: projParams, owned: true },
  list_project_containers: { scope: "container:read", handler: listProjectContainersRoute, method: "GET", path: proj("/containers"), params: projParams, owned: true },
  list_containers: { scope: "container:read", handler: listContainersRoute, method: "GET", path: proj("/compose-containers"), params: projParams, owned: true },
  get_workload_health: { scope: "container:read", handler: workloadHealthRoute, method: "GET", path: (i) => `/projects/${i.projectId}/workloads/web/health`, params: (i) => ({ projectId: i.projectId, service: "web" }), owned: true },
  get_workload_logs: { scope: "logs:read", handler: workloadLogsRoute, method: "GET", path: (i) => `/projects/${i.projectId}/workloads/web/logs`, params: (i) => ({ projectId: i.projectId, service: "web" }), owned: true },
  import_score_project: { scope: "projects:write", handler: scoreImportRoute, method: "POST", path: () => "/projects/import-score", params: () => ({}), body: (i) => ({ scoreYaml: "score", serverId: i.serverId, repoUrl: "https://github.com/sam/app.git" }) },
  list_env_sets: { scope: "env:read", handler: listEnvSetsRoute, method: "GET", path: () => "/env-sets", params: () => ({}) },
  create_env_set: { scope: "env:write", handler: createEnvSetRoute, method: "POST", path: () => "/env-sets", params: () => ({}), body: () => ({ name: "Shared" }) },
  update_env_set: { scope: "env:write", handler: updateEnvSetRoute, method: "PATCH", path: () => `/env-sets/${SAMPLE_SET_ID}`, params: () => ({ setId: SAMPLE_SET_ID }), body: () => ({ name: "Shared" }) },
  delete_env_set: { scope: "env:write", handler: deleteEnvSetRoute, method: "DELETE", path: () => `/env-sets/${SAMPLE_SET_ID}`, params: () => ({ setId: SAMPLE_SET_ID }), body: () => ({ confirmName: "Shared" }) },
  list_env_set_vars: { scope: "env:read", handler: listEnvSetVarsRoute, method: "GET", path: () => `/env-sets/${SAMPLE_SET_ID}/env`, params: () => ({ setId: SAMPLE_SET_ID }) },
  set_env_set_var: { scope: "env:write", handler: setEnvSetVarRoute, method: "PUT", path: () => `/env-sets/${SAMPLE_SET_ID}/env/SAMPLE_KEY`, params: () => ({ setId: SAMPLE_SET_ID, key: "SAMPLE_KEY" }), body: () => ({ value: "x" }) },
  delete_env_set_var: { scope: "env:write", handler: deleteEnvSetVarRoute, method: "DELETE", path: () => `/env-sets/${SAMPLE_SET_ID}/env/SAMPLE_KEY`, params: () => ({ setId: SAMPLE_SET_ID, key: "SAMPLE_KEY" }) },
  list_github_installations: { scope: "projects:read", handler: listGithubInstallationsRoute, method: "GET", path: () => "/github/installations", params: () => ({}) },
  list_github_installation_repos: { scope: "projects:read", handler: listGithubReposRoute, method: "GET", path: () => "/github/installations/123/repositories", params: () => ({ installationId: "123" }) },
  list_github_branches: { scope: "projects:read", handler: listGithubBranchesRoute, method: "GET", path: () => "/github/installations/123/branches?repo=sam%2Fapp", params: () => ({ installationId: "123" }) },
  list_jobs: { scope: "jobs:read", handler: listScheduledJobsRoute, method: "GET", path: proj("/jobs"), params: projParams, owned: true },
  create_job: { scope: "jobs:write", handler: createScheduledJobRoute, method: "POST", path: proj("/jobs"), params: projParams, body: () => ({ name: "Scoped job", schedule: "0 * * * *", timeZone: "UTC", command: "true" }), owned: true },
  update_job: { scope: "jobs:write", handler: updateScheduledJobRoute, method: "PATCH", path: (i) => `/projects/${i.projectId}/jobs/${SAMPLE_JOB_ID}`, params: (i) => ({ projectId: i.projectId, jobId: SAMPLE_JOB_ID }), body: () => ({ name: "Updated job" }), owned: true },
  get_scheduled_job_logs: { scope: "jobs:read", handler: scheduledJobLogsRoute, method: "GET", path: (i) => `/projects/${i.projectId}/jobs/${SAMPLE_JOB_ID}/logs`, params: (i) => ({ projectId: i.projectId, jobId: SAMPLE_JOB_ID }), owned: true },
  list_job_runs: { scope: "jobs:read", handler: scheduledJobRunsRoute, method: "GET", path: (i) => `/projects/${i.projectId}/jobs/${SAMPLE_JOB_ID}/runs`, params: (i) => ({ projectId: i.projectId, jobId: SAMPLE_JOB_ID }), owned: true },
  get_job_run: { scope: "jobs:read", handler: scheduledJobRunRoute, method: "GET", path: (i) => `/projects/${i.projectId}/jobs/${SAMPLE_JOB_ID}/runs/${SAMPLE_RUN_ID}`, params: (i) => ({ projectId: i.projectId, jobId: SAMPLE_JOB_ID, runId: SAMPLE_RUN_ID }), owned: true },
  get_job_run_logs: { scope: "jobs:read", handler: scheduledJobRunLogsRoute, method: "GET", path: (i) => `/projects/${i.projectId}/jobs/${SAMPLE_JOB_ID}/runs/${SAMPLE_RUN_ID}/logs`, params: (i) => ({ projectId: i.projectId, jobId: SAMPLE_JOB_ID, runId: SAMPLE_RUN_ID }), owned: true },
  run_job: { scope: "jobs:write", handler: runScheduledJobRoute, method: "POST", path: (i) => `/projects/${i.projectId}/jobs/${SAMPLE_JOB_ID}/run`, params: (i) => ({ projectId: i.projectId, jobId: SAMPLE_JOB_ID }), body: () => ({ confirmName: "Scoped job" }), owned: true },
  cancel_scheduled_job: { scope: "jobs:write", handler: cancelScheduledJobRoute, method: "POST", path: (i) => `/projects/${i.projectId}/jobs/${SAMPLE_JOB_ID}/cancel`, params: (i) => ({ projectId: i.projectId, jobId: SAMPLE_JOB_ID }), owned: true },
  cancel_job_run: { scope: "jobs:write", handler: cancelScheduledJobRunRoute, method: "POST", path: (i) => `/projects/${i.projectId}/jobs/${SAMPLE_JOB_ID}/runs/${SAMPLE_RUN_ID}/cancel`, params: (i) => ({ projectId: i.projectId, jobId: SAMPLE_JOB_ID, runId: SAMPLE_RUN_ID }), owned: true },
  list_notification_destinations: { scope: "notifications:read", handler: listNotificationDestinationsRoute, method: "GET", path: () => "/notification-destinations", params: () => ({}) },
  create_notification_destination: { scope: "notifications:write", handler: createNotificationDestinationRoute, method: "POST", path: () => "/notification-destinations", params: () => ({}), body: () => ({ name: "Webhook", kind: "webhook", url: "https://example.com/hook" }) },
  update_notification_destination: { scope: "notifications:write", handler: updateNotificationDestinationRoute, method: "PATCH", path: () => `/notification-destinations/${SAMPLE_DESTINATION_ID}`, params: () => ({ destinationId: SAMPLE_DESTINATION_ID }), body: () => ({ name: "Webhook" }) },
  delete_notification_destination: { scope: "notifications:write", handler: deleteNotificationDestinationRoute, method: "DELETE", path: () => `/notification-destinations/${SAMPLE_DESTINATION_ID}`, params: () => ({ destinationId: SAMPLE_DESTINATION_ID }) },
  test_notification_destination: { scope: "notifications:read", handler: testNotificationDestinationRoute, method: "POST", path: () => `/notification-destinations/${SAMPLE_DESTINATION_ID}/test`, params: () => ({ destinationId: SAMPLE_DESTINATION_ID }) },
  replay_destination_events: { scope: "notifications:read", handler: replayNotificationDestinationRoute, method: "POST", path: (i) => `/notification-destinations/${i.destinationId}/replay`, params: (i) => ({ destinationId: i.destinationId }), body: () => ({ limit: 5, since: "2026-11-05T12:00:00.000Z" }), owned: true },
  list_project_notification_destinations: { scope: "notifications:read", handler: listProjectNotificationDestinationsRoute, method: "GET", path: proj("/notification-destinations"), params: projParams, owned: true },
  set_project_notification_destination: { scope: "notifications:write", handler: setProjectNotificationDestinationRoute, method: "PUT", path: (i) => `/projects/${i.projectId}/notification-destinations/${SAMPLE_DESTINATION_ID}`, params: (i) => ({ projectId: i.projectId, destinationId: SAMPLE_DESTINATION_ID }), body: () => ({ events: ["alerts"] }), owned: true },
  remove_project_notification_destination: { scope: "notifications:write", handler: removeProjectNotificationDestinationRoute, method: "DELETE", path: (i) => `/projects/${i.projectId}/notification-destinations/${SAMPLE_DESTINATION_ID}`, params: (i) => ({ projectId: i.projectId, destinationId: SAMPLE_DESTINATION_ID }), owned: true },
  list_project_registry_credentials: { scope: "deployments:read", handler: listRegistryCredentialsRoute, method: "GET", path: proj("/registry-credentials"), params: projParams, owned: true },
  set_project_registry_credential: { scope: "deployments:write", handler: setRegistryCredentialRoute, method: "PUT", path: (i) => `/projects/${i.projectId}/registry-credentials/ghcr.io`, params: (i) => ({ projectId: i.projectId, registry: "ghcr.io" }), body: () => ({ username: "robot", secret: "secret" }), owned: true },
  delete_project_registry_credential: { scope: "deployments:write", handler: deleteRegistryCredentialRoute, method: "DELETE", path: (i) => `/projects/${i.projectId}/registry-credentials/ghcr.io`, params: (i) => ({ projectId: i.projectId, registry: "ghcr.io" }), owned: true },
  list_security_findings: { scope: "projects:read", handler: listSecurityFindingsRoute, method: "GET", path: proj("/security"), params: projParams, owned: true },
  scan_security_findings: { scope: "projects:write", handler: scanSecurityFindingsRoute, method: "POST", path: proj("/security/scan"), params: projParams, owned: true },
  scan_project_image: { scope: "projects:write", handler: v1Route("scan_project_image"), method: "POST", path: proj("/image-scan"), params: projParams, body: () => ({ imageRef: "alpine:3.20" }), owned: true },
  list_project_image_scans: { scope: "projects:read", handler: v1Route("list_project_image_scans"), method: "GET", path: proj("/image-scans"), params: projParams, owned: true },
};

const callSpec = (spec: Spec, ids: Ids, secret: string | null) =>
  run(spec.handler, req(`${spec.path(ids)}${spec.query?.(ids) ?? ""}`, { method: spec.method, secret, body: spec.body?.(ids) }), spec.params(ids));

const FIRST = ["get_me", "list_projects", "get_project", "list_deployments", "deploy_branch", "redeploy", "cancel_deployment", "rollback_deployment", "get_logs", "list_domains", "get_server_usage"];
const SSH_IDS = [
  "cancel_job_run",
  "cancel_scheduled_job",
  "create_job",
  "delete_job",
  "diagnose_deployment",
  "get_container_inventory",
  "get_deployment_logs",
  "get_deployment_volumes",
  "get_job_run",
  "get_job_run_logs",
  "get_killed_container_logs",
  "get_log_context",
  "get_logs",
  "get_project_container",
  "get_project_health",
  "get_project_resources",
  "get_resource_history",
  "get_resource_quota",
  "get_scheduled_job_logs",
  "get_server_usage",
  "get_service_status",
  "get_volumes",
  "get_workload_health",
  "get_workload_logs",
  "list_containers",
  "list_job_runs",
  "list_project_containers",
  "replace_job_steps",
  "replay_notification_channel",
  "run_job",
  "scan_project_image",
  "search_logs",
  "test_notification_channel",
  "update_deployment_resources",
  "update_job",
];

describe("the endpoint list", () => {
  it("names no endpoint that is not registered and covers new API routes", () => {
    // Later parity passes added many endpoints, each covered by its own test
    // file, so this older table need not enumerate all of them. It must not
    // name a stale id.
    const ids = new Set(ENDPOINTS.map((e) => e.id));
    expect(Object.keys(SPECS).filter((id) => !ids.has(id))).toEqual([]);
    expect(FIRST.every((id) => ids.has(id))).toBe(true);
    const rawOnly = new Set(["get_prometheus_metrics", "deploy_project_archive"]);
    expect(ENDPOINTS.filter((e) => rawOnly.has(e.id)).map((e) => e.id).sort()).toEqual(["deploy_project_archive", "get_prometheus_metrics"]);
    for (const id of [
      "list_project_templates", "create_project_from_template", "get_build_credentials", "create_build_credentials",
      "revoke_build_credentials", "export_env_placeholders", "get_deploy_hook", "get_service_status",
      "get_resource_overview", "get_project_usage", "get_usage", "get_project_usage_recommendations",
      "get_project_resource_limits", "set_project_resource_limits", "list_crash_events", "get_crash_event",
      "list_notification_destinations", "create_notification_destination", "replay_destination_events",
      "list_project_registry_credentials", "set_project_registry_credential", "delete_project_registry_credential",
    ]) {
      expect(SPECS[id], id).toBeDefined();
    }
  });

  it("declares in the table the scope each endpoint really needs", () => {
    for (const ep of ENDPOINTS) {
      if (SPECS[ep.id]) expect(SPECS[ep.id].scope, ep.id).toBe(ep.scope);
    }
  });

  it("puts SSH-backed endpoints in the SSH bucket and non-SSH changes in the write bucket", () => {
    const byId = new Map(ENDPOINTS.map((e) => [e.id, e]));
    const sshEndpoints = ENDPOINTS.filter((e) => e.bucket === "ssh" && e.tag !== "Terminal" && e.tag !== "Files").map((e) => e.id);
    expect(sshEndpoints.sort()).toEqual([...SSH_IDS].sort());
    for (const id of SSH_IDS) {
      expect(byId.get(id)!.bucket, id).toBe("ssh");
    }
    for (const ep of ENDPOINTS.filter((e) => !e.readOnly && e.tag !== "Terminal" && e.tag !== "Files")) {
      // Job runs, lifecycle actions and a few deployment steps open an SSH
      // session, so they deliberately use the smaller ssh allowance instead.
      expect(["write", "ssh"], ep.id).toContain(ep.bucket);
    }
  });
});

describe("authentication and scopes", () => {
  it("answers 401 without a token and never consults the browser session", async () => {
    for (const [id, spec] of Object.entries(SPECS)) {
      const res = await callSpec(spec, mine, null);
      expect(res.status, id).toBe(401);
      expect(res.headers.get("www-authenticate"), id).toBe("Bearer");
    }
    expect(getCurrentUser).not.toHaveBeenCalled();
    expect(sshWasUsed()).toBe(false);
  });

  it("answers 403 naming the scope when a token lacks it, before doing anything", async () => {
    const before = await counts();
    const withoutByScope = new Map<Scope, string>();
    for (const [id, spec] of Object.entries(SPECS)) {
      rateLimiter().clear();
      let without = withoutByScope.get(spec.scope);
      if (!without) {
        without = await token(ALL.filter((s) => s !== spec.scope));
        withoutByScope.set(spec.scope, without);
      }
      const res = await callSpec(spec, mine, without);
      const e = await errorOf(res);
      expect(res.status, id).toBe(403);
      expect(e.code, id).toBe("forbidden");
      expect(e.message, id).toContain(spec.scope);
    }
    expect(await counts()).toEqual(before);
    expect(sshWasUsed()).toBe(false);
  });

  it("does not let a read scope act as the matching write scope", async () => {
    const secret = await token(["env:read", "projects:read", "domains:read", "deployments:read"]);
    const before = await counts();
    for (const id of ["set_env_var", "delete_env_var", "create_project", "update_project", "delete_project", "add_domain", "remove_domain", "verify_domain", "rotate_deploy_hook", "revoke_deploy_hook"]) {
      expect((await callSpec(SPECS[id], mine, secret)).status, id).toBe(403);
    }
    expect(await counts()).toEqual(before);
  });
});

describe("ownership", () => {
  it("answers 404 for another user's project, deployment, server and domain, and changes nothing", async () => {
    const secret = await token();
    const before = await counts();
    for (const [id, spec] of Object.entries(SPECS)) {
      if (!spec.owned) continue;
      rateLimiter().clear();
      const res = await callSpec(spec, theirs, secret);
      expect(await errorOf(res), id).toMatchObject({ status: 404, code: "not_found" });
    }
    // Unknown ids look exactly the same.
    const ghost: Ids = { projectId: "no-such-id", deploymentId: "no-such-id", serverId: "no-such-id", domainId: "no-such-id", destinationId: "no-such-id" };
    for (const [id, spec] of Object.entries(SPECS)) {
      if (!spec.owned || id === "create_project" || id === "add_domain") continue;
      rateLimiter().clear();
      const res = await callSpec(spec, ghost, secret);
      expect(await errorOf(res), `ghost ${id}`).toMatchObject({ status: 404, code: "not_found" });
    }
    expect(await counts()).toEqual(before);
    expect(sshWasUsed()).toBe(false);
    expect(await ctx.db.select().from(schema.envVars).where(eq(schema.envVars.projectId, theirProjectId))).toHaveLength(1);
    expect((await ctx.db.select().from(schema.domains).where(eq(schema.domains.id, theirDomainId)))).toHaveLength(1);
  });

  it("does not let a project in the body point at someone else's project or server", async () => {
    const secret = await token();
    const bad = await run(addDomainRoute, req("/domains", { secret, method: "POST", body: { serverId: myServerId, domain: "x.example.com", port: 3000, projectId: theirProjectId } }));
    expect(bad.status).toBe(404);
    expect((await ctx.db.select().from(schema.domains).where(eq(schema.domains.domain, "x.example.com")))).toHaveLength(0);
  });

  it("lists only the caller's servers", async () => {
    const res = await run(listServersRoute, req("/servers", { secret: await token() }));
    const { servers } = await res.json();
    expect(servers.map((s: { id: string }) => s.id)).toEqual([myServerId]);
  });
});

// --------------------------------------------------------------- projects

describe("create, change and delete a project", () => {
  it("creates a project on the caller's server, audits it with the token, and returns the public shape", async () => {
    const t = await mint(["projects:write", "projects:read"]);
    const res = await run(createProjectRoute, req("/projects", { secret: t.secret, method: "POST", body: { serverId: myServerId, name: "Fresh Site", repoUrl: "https://github.com/sam/fresh.git", runtime: "static", port: 3901, outputDir: "dist" } }));
    expect(res.status).toBe(201);
    const { project } = await res.json();
    expect(project).toMatchObject({ slug: "fresh-site", name: "Fresh Site", branch: "main", runtime: "static", port: 3901, autoDeploy: true, buildLocation: "container", serverId: myServerId, state: null, latestDeployment: null, repo: null });
    for (const hidden of ["hookActive", "analyticsKey", "nestUsername", "repoUrl", "installationId"]) expect(project).not.toHaveProperty(hidden);

    const row = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, project.id)).get();
    expect(row).toMatchObject({ userId: me.id, installationId: null, repoFullName: null, outputDir: "dist" });
    const [entry] = (await auditRows("project.create")).filter((r) => r.target === project.id);
    expect(entry.meta).toMatchObject({ name: "Fresh Site", via: "api", token: t.id });
    expect(JSON.stringify(entry)).not.toContain(t.secret);
  });

  it("refuses a repeated slug, a used port, a bad host, and fields it does not accept", async () => {
    const secret = await token();
    const base = { serverId: myServerId, name: "Dup", repoUrl: "https://github.com/sam/dup.git", runtime: "node", port: 3902 };
    const post = (body: unknown) => run(createProjectRoute, req("/projects", { secret, method: "POST", body }));
    expect((await post({ ...base, slug: "app" })).status).toBe(409);
    expect((await post({ ...base, port: 3000 })).status).toBe(409);
    for (const bad of [
      { ...base, repoUrl: "https://evil.example/x.git" },
      { ...base, repoUrl: "http://github.com/sam/x.git" },
      { ...base, port: 22 },
      { ...base, port: 20500 },
      { ...base, runtime: "cobol" },
      { ...base, installationId: 5 },
      { ...base, repoFullName: "other/private" },
      { ...base, userId: other.id },
      { ...base, startCommand: "a\nb" },
      { ...base, name: "" },
      {},
      "not json",
    ]) {
      expect((await post(bad)).status, JSON.stringify(bad).slice(0, 60)).toBe(400);
    }
    expect(await ctx.db.select().from(schema.projects).where(eq(schema.projects.name, "Dup"))).toHaveLength(0);
  });

  it("changes only the settings that were sent, and does not reset the others to their defaults", async () => {
    const t = await mint(["projects:write", "projects:read"]);
    await ctx.db.update(schema.projects).set({ autoDeploy: false, healthPath: "/custom", productionBranch: "trunk", rootDir: "web" }).where(eq(schema.projects.id, projectId));

    const res = await run(updateProjectRoute, req(`/projects/${projectId}`, { secret: t.secret, method: "PATCH", body: { startCommand: "node server.js" } }), { projectId });
    expect(res.status).toBe(200);
    expect((await res.json()).project).toMatchObject({ startCommand: "node server.js", autoDeploy: false, healthPath: "/custom", branch: "trunk" });
    const row = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get();
    expect(row).toMatchObject({ rootDir: "web", autoDeploy: false, healthPath: "/custom", productionBranch: "trunk", startCommand: "node server.js" });

    const entries = (await auditRows("project.update")).filter((r) => r.meta?.token === t.id);
    expect(entries).toHaveLength(1);
    expect(entries[0].meta).toMatchObject({ fields: "startCommand", via: "api" });
    expect(row?.buildLocation).toBe("container");

    // Container is a supported native build location; unsupported values are rejected.
    const buildLocation = await run(updateProjectRoute, req(`/projects/${projectId}`, { secret: t.secret, method: "PATCH", body: { buildLocation: "container" } }), { projectId });
    expect(buildLocation.status).toBe(200);
    expect((await buildLocation.json()).project.buildLocation).toBe("container");
    for (const unsupported of ["central", "docker"]) {
      expect((await run(updateProjectRoute, req(`/projects/${projectId}`, { secret: t.secret, method: "PATCH", body: { buildLocation: unsupported } }), { projectId })).status, unsupported).toBe(400);
    }

    const runtimeChange = await run(updateProjectRoute, req(`/projects/${projectId}`, { secret: t.secret, method: "PATCH", body: { runtime: "python" } }), { projectId });
    expect(runtimeChange.status).toBe(200);
    expect((await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get())).toMatchObject({ runtime: "python", rootDir: "web", autoDeploy: false, healthPath: "/custom" });
    expect((await run(updateProjectRoute, req(`/projects/${projectId}`, { secret: t.secret, method: "PATCH", body: { runtime: "node" } }), { projectId })).status).toBe(200);

    // A queued deployment pins the project's current port, so the seeded
    // deployment must be finished before the port itself can move.
    await ctx.db.update(schema.deployments).set({ state: "ready", finishedAt: new Date() }).where(eq(schema.deployments.id, deploymentId));

    // Null puts a command back to its default, and a port can move.
    const cleared = await run(updateProjectRoute, req(`/projects/${projectId}`, { secret: t.secret, method: "PATCH", body: { startCommand: null, port: 3050, autoDeploy: true } }), { projectId });
    expect((await cleared.json()).project).toMatchObject({ startCommand: null, port: 3050, autoDeploy: true });

    await ctx.db.update(schema.projects).set({ autoDeploy: true, healthPath: "/", productionBranch: "main", rootDir: ".", port: 3000, listenPort: 3000 }).where(eq(schema.projects.id, projectId));
    // The later detail tests still describe the fixture as a queued deployment.
    await ctx.db.update(schema.deployments).set({ state: "queued", startedAt: null, finishedAt: null }).where(eq(schema.deployments.id, deploymentId));
  });

  it("accepts the container build location, rejects unsupported values, and reports the stored location", async () => {
    const t = await mint(["projects:write", "projects:read"]);

    for (const unsupported of ["central", "docker"]) {
      const created = await run(createProjectRoute, req("/projects", { secret: t.secret, method: "POST", body: { serverId: myServerId, name: `Unsupported ${unsupported}`, repoUrl: "https://github.com/sam/trusted.git", runtime: "node", port: 3976, buildLocation: unsupported } }));
      expect(created.status, unsupported).toBe(400);
    }
    expect(await ctx.db.select().from(schema.projects).where(eq(schema.projects.name, "Trusted"))).toHaveLength(0);

    const created = await run(createProjectRoute, req("/projects", { secret: t.secret, method: "POST", body: { serverId: myServerId, name: "Trusted", repoUrl: "https://github.com/sam/trusted.git", runtime: "node", port: 3976, buildLocation: "container" } }));
    expect(created.status).toBe(201);
    const { project: trusted } = await created.json();
    expect(trusted.buildLocation).toBe("container");
    expect(await ctx.db.select().from(schema.projects).where(eq(schema.projects.name, "Trusted"))).toHaveLength(1);

    const beforePatch = await counts();
    // Unsupported updates fail without changing the saved location or auditing a change.
    const patched = await run(updateProjectRoute, req(`/projects/${projectId}`, { secret: t.secret, method: "PATCH", body: { buildLocation: "central", healthPath: "/up" } }), { projectId });
    expect(patched.status).toBe(400);
    const row = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get();
    expect(row).toMatchObject({ buildLocation: "container", healthPath: "/" });
    expect(await counts()).toEqual(beforePatch);

    const supportedPatch = await run(updateProjectRoute, req(`/projects/${projectId}`, { secret: t.secret, method: "PATCH", body: { buildLocation: "container", healthPath: "/up" } }), { projectId });
    expect(supportedPatch.status).toBe(200);
    expect((await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get())).toMatchObject({ buildLocation: "container", healthPath: "/up" });

    // The field is readable from the stored project configuration.
    const listed = await run(listProjectsRoute, req("/projects", { secret: t.secret }));
    const { projects } = await listed.json();
    expect(projects.length).toBeGreaterThan(0);
    for (const p of projects) expect(p.buildLocation).toBe("container");

    // The dashboard route takes only container too.
    const dashboard = (buildLocation: string) =>
      run(dashboardPatchRoute as unknown as Handler, new NextRequest(`http://localhost:3000/api/projects/${projectId}`, { method: "PATCH", headers: { "content-type": "application/json", origin: "http://localhost:3000" }, body: JSON.stringify({ buildLocation }) }), { id: projectId });
    expect((await dashboard("central")).status).toBe(400);
    expect((await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get())?.buildLocation).toBe("container");
    const ok = await dashboard("container");
    expect(ok.status).toBe(200);
    expect((await ok.json()).project).toMatchObject({ buildLocation: "container" });
  });

  it("refuses an empty change, a clashing or reserved port, and unknown or unsafe fields", async () => {
    const secret = await token();
    const patch = (body: unknown) => run(updateProjectRoute, req(`/projects/${projectId}`, { secret, method: "PATCH", body }), { projectId });
    for (const body of [{}, { port: 22 }, { port: 25000 }, { buildCommand: "a\nb" }, { productionBranch: "--x" }, { healthPath: "nope" }, { name: "Renamed" }, { runtime: "cobol" }, { serverId: theirServerId }, { slug: "x" }, { port: "3000" }]) {
      expect((await patch(body)).status, JSON.stringify(body)).toBe(400);
    }
    const clash = await run(createProjectRoute, req("/projects", { secret, method: "POST", body: { serverId: myServerId, name: "Other port", repoUrl: "https://github.com/sam/o.git", runtime: "node", port: 3905 } }));
    const otherId = (await clash.json()).project.id as string;
    expect((await run(updateProjectRoute, req(`/projects/${otherId}`, { secret, method: "PATCH", body: { port: 3000 } }), { projectId: otherId })).status).toBe(409);
  });

  it("deletes records only by default, and audits it with the token", async () => {
    const t = await mint(["projects:write"]);
    const doomed = await createProject(me.id, { serverId: myServerId, name: "Doomed", repoUrl: "https://github.com/sam/d.git", runtime: "node", port: 3910 });
    const res = await run(deleteProjectRoute, req(`/projects/${doomed.id}`, { secret: t.secret, method: "DELETE", body: { confirmName: "Doomed" } }), { projectId: doomed.id });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true, projectId: doomed.id, removedFromServer: false });
    expect(await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, doomed.id))).toHaveLength(0);
    expect(sshWasUsed()).toBe(false);
    const [entry] = (await auditRows("project.delete")).filter((r) => r.meta?.token === t.id);
    expect(entry.meta).toMatchObject({ name: "Doomed", via: "api", removedFromServer: false });
  });

  it("also removes the app from the container only when asked, and keeps the project if that fails", async () => {
    const secret = await token();
    const doomed = await createProject(me.id, { serverId: myServerId, name: "Doomed Two", repoUrl: "https://github.com/sam/d2.git", runtime: "node", port: 3911 });
    scriptReply = () => ({ code: 0, stdout: "home=/home/sam\nuid=0\n" });
    const ok = await run(deleteProjectRoute, req(`/projects/${doomed.id}?removeFromServer=true`, { secret, method: "DELETE", body: { confirmName: "Doomed Two" } }), { projectId: doomed.id });
    expect(ok.status).toBe(200);
    expect((await ok.json()).removedFromServer).toBe(true);
    expect(sshWasUsed()).toBe(true);
    expect(await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, doomed.id))).toHaveLength(0);

    const stays = await createProject(me.id, { serverId: myServerId, name: "Stays", repoUrl: "https://github.com/sam/s.git", runtime: "node", port: 3912 });
    scriptReply = (command) => (command.includes("rm") || command.includes("systemctl") ? { code: 7, stderr: "/home/sam/secret path" } : { code: 0, stdout: "home=/home/sam\nuid=0\n" });
    const failed = await run(deleteProjectRoute, req(`/projects/${stays.id}?removeFromServer=true`, { secret, method: "DELETE", body: { confirmName: "Stays" } }), { projectId: stays.id });
    expect(failed.status).toBe(502);
    expect((await failed.text())).not.toContain("secret path");
    expect(await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, stays.id))).toHaveLength(1);

    for (const bad of ["maybe", "1", ""]) {
      expect((await run(deleteProjectRoute, req(`/projects/${stays.id}?removeFromServer=${bad}`, { secret, method: "DELETE", body: { confirmName: "Stays" } }), { projectId: stays.id })).status, bad).toBe(400);
    }
    await ctx.db.delete(schema.projects).where(eq(schema.projects.id, stays.id));
  });

  it("takes removeFromServer from the small SSH allowance too", async () => {
    const secret = await token();
    scriptReply = () => ({ code: 0, stdout: "home=/home/sam\nuid=0\n" });
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) {
      ids.push((await createProject(me.id, { serverId: myServerId, name: `Bulk ${i}`, repoUrl: "https://github.com/sam/b.git", runtime: "node", port: 3920 + i })).id);
    }
    const statuses: number[] = [];
    for (const id of ids) {
      statuses.push((await run(deleteProjectRoute, req(`/projects/${id}?removeFromServer=true`, { secret, method: "DELETE", body: { confirmName: `Bulk ${ids.indexOf(id)}` } }), { projectId: id })).status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
    for (const id of ids) await ctx.db.delete(schema.projects).where(eq(schema.projects.id, id));
  });
});

describe("runtime query endpoints", () => {
  it("searches problem lines in one project service and returns an older-page cursor", async () => {
    const secret = await token(["logs:read"]);
    scriptReply = () => ({ code: 0, stdout: [
      "2026-11-24T10:00:00+00:00 nest app[123]: INFO ready",
      "2026-11-24T10:00:01+00:00 nest app[123]: ERROR boom first",
      "2026-11-24T10:00:02+00:00 nest app[123]: ERROR boom second",
    ].join("\n") });
    const get = (query: string) => run(searchLogsRoute, req(`/projects/${projectId}/logs/search${query}`, { secret }), { projectId });
    const page = await (await get("?q=boom&level=problems&limit=1")).json();
    expect(page.lines).toEqual(["2026-11-24T10:00:02+00:00 nest app[123]: ERROR boom second"]);
    expect(page.older).toMatch(/^\d+\.\d+$/);
    const older = await (await get(`?q=boom&level=problems&limit=1&before=${page.older}`)).json();
    expect(older.lines).toEqual(["2026-11-24T10:00:01+00:00 nest app[123]: ERROR boom first"]);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(40 * 1024);
  });

  it("reads log context inside the requested timestamp window", async () => {
    const secret = await token(["logs:read"]);
    const at = Date.parse("2026-11-24T10:00:00.000Z");
    scriptReply = () => ({ code: 0, stdout: "before\nneedle\nafter\n" });
    const res = await run(logContextRoute, req(`/projects/${projectId}/logs/context?at=${at}&beforeSeconds=30&afterSeconds=45`, { secret }), { projectId });
    expect(res.status).toBe(200);
    expect((await res.json()).lines).toEqual(["before", "needle", "after"]);
    const command = session.script.mock.calls.at(-1)?.[0] as string;
    expect(command).toContain("--since '2026-11-24T09:59:30.000Z'");
    expect(command).toContain("--until '@1795514445'");
  });

  it("lists and triages project client-error groups with separate read and write scopes", async () => {
    const reader = await token(["analytics:read"]);
    const listed = await run(projectErrorsRoute, req(`/projects/${projectId}/errors?status=open&limit=5`, { secret: reader }), { projectId });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      source: "client-analytics",
      groups: [{ fingerprint: errorFingerprint, message: "TypeError: Sample failure", status: "open" }],
      truncated: false,
    });

    const writer = await token(["projects:write"]);
    const triaged = await run(triageErrorRoute, req(`/projects/${projectId}/errors/${errorFingerprint}`, { secret: writer, method: "POST", body: { action: "resolve" } }), { projectId, fingerprint: errorFingerprint });
    expect(triaged.status).toBe(200);
    expect(await triaged.json()).toEqual({ status: "resolved", assigneeId: null });
    const missingAssignee = await run(triageErrorRoute, req(`/projects/${projectId}/errors/${errorFingerprint}`, { secret: writer, method: "POST", body: { action: "assign" } }), { projectId, fingerprint: errorFingerprint });
    expect((await errorOf(missingAssignee)).status).toBe(400);
  });
});

// ------------------------------------------------------------ build output

describe("deployment detail and build output", () => {
  it("returns one deployment with its times", async () => {
    const res = await run(getDeploymentRoute, req(`/deployments/${deploymentId}`, { secret: await token(["deployments:read"]) }), { deploymentId });
    expect(res.status).toBe(200);
    expect((await res.json()).deployment).toMatchObject({ id: deploymentId, projectId, state: "queued", env: "production", startedAt: null, finishedAt: null, port: 3000 });
  });

  it("returns build lines oldest first, can continue after a line id, and caps the page", async () => {
    const secret = await token(["deployments:read"]);
    const get = (q: string) => run(deploymentLogsRoute, req(`/deployments/${deploymentId}/logs${q}`, { secret }), { deploymentId });
    const all = await (await get("")).json();
    expect(all.lines.map((l: { message: string }) => l.message)).toEqual(["Cloning", "Slow install", "Build failed"]);
    expect(all.lines[2].level).toBe("error");
    expect(all.more).toBe(false);
    expect(all.nextAfter).toBe(all.lines[2].id);

    const rest = await (await get(`?after=${all.lines[0].id}`)).json();
    expect(rest.lines).toHaveLength(2);
    const page = await (await get("?limit=1")).json();
    expect(page.lines).toHaveLength(1);
    expect(page.more).toBe(true);
    const none = await (await get(`?after=${all.nextAfter}`)).json();
    expect(none).toMatchObject({ lines: [], more: false, nextAfter: all.nextAfter });
    for (const bad of ["?limit=0", "?limit=1001", "?after=-1", "?after=x"]) expect((await get(bad)).status, bad).toBe(400);
    expect(sshWasUsed()).toBe(false);
  });

  it("caps build log response bytes and marks the clipped message", async () => {
    await ctx.db.update(schema.deploymentLogs)
      .set({ message: "x".repeat(100_000) })
      .where(and(eq(schema.deploymentLogs.deploymentId, deploymentId), eq(schema.deploymentLogs.message, "Build failed")));
    const secret = await token(["deployments:read"]);
    const res = await run(deploymentLogsRoute, req(`/deployments/${deploymentId}/logs?limit=500`, { secret }), { deploymentId });
    const bodyText = await res.text();
    const body = JSON.parse(bodyText);
    expect(Buffer.byteLength(bodyText)).toBeLessThanOrEqual(40 * 1024);
    expect(body.truncated).toBe(true);
    expect(body.lines.at(-1).message.length).toBeLessThan(100_000);
    expect(body.nextAfter).toBe(body.lines.at(-1).id);
  });
});

// ------------------------------------------------------- environment variables

describe("environment variables", () => {
  it("lists names and targets only", async () => {
    const res = await run(listEnvRoute, req(`/projects/${projectId}/env`, { secret: await token(["env:read"]) }), { projectId });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.env).toEqual([{ key: "API_KEY", target: "production" }]);
    expect(body.items).toEqual(body.env);
    expect(body.total).toBe(1);
    expect(body.nextCursor).toBeNull();
  });

  it("sets a variable write-only, stores it sealed, audits it with the token, and never echoes the value", async () => {
    const t = await mint(["env:write", "env:read"]);
    const value = "another-secret-value-5d2e";
    const res = await run(setEnvRoute, req(`/projects/${projectId}/env/DB_URL`, { secret: t.secret, method: "PUT", body: { value, target: "preview" } }), { projectId, key: "DB_URL" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ env: { key: "DB_URL", target: "preview" } });
    expect(await revealEnvVar(projectId, "DB_URL", "preview")).toBe(value);
    const stored = await ctx.db.select().from(schema.envVars).where(eq(schema.envVars.key, "DB_URL")).get();
    expect(stored!.valueEnc).not.toContain(value);

    const [entry] = (await auditRows("env.set")).filter((r) => r.meta?.token === t.id);
    expect(entry.meta).toMatchObject({ name: "DB_URL", target: "preview", via: "api" });
    expect(JSON.stringify(entry)).not.toContain(value);
    bodies.push(JSON.stringify(entry));

    // Replacing keeps one entry per name and target.
    await run(setEnvRoute, req(`/projects/${projectId}/env/DB_URL`, { secret: t.secret, method: "PUT", body: { value: "v2", target: "preview" } }), { projectId, key: "DB_URL" });
    expect(await ctx.db.select().from(schema.envVars).where(and(eq(schema.envVars.projectId, projectId), eq(schema.envVars.key, "DB_URL")))).toHaveLength(1);
    expect(await revealEnvVar(projectId, "DB_URL", "preview")).toBe("v2");
    // Without a target it is for everything.
    await run(setEnvRoute, req(`/projects/${projectId}/env/DB_URL`, { secret: t.secret, method: "PUT", body: { value: "v3" } }), { projectId, key: "DB_URL" });
    expect(await revealEnvVar(projectId, "DB_URL", "all")).toBe("v3");
  });

  it("refuses bad names, reserved names, bad targets, big values and unknown fields without echoing the value", async () => {
    const secret = await token(["env:write"]);
    const put = (key: string, body: unknown) => run(setEnvRoute, req(`/projects/${projectId}/env/${key}`, { secret, method: "PUT", body }), { projectId, key });
    const leaky = "leaky-value-should-not-appear-in-errors";
    for (const [key, body] of [
      ["1BAD", { value: leaky }],
      ["PORT", { value: leaky }],
      ["path", { value: leaky }],
      ["OK_KEY", { value: leaky, target: "staging" }],
      ["OK_KEY", { value: "x".repeat(10_001) }],
      ["OK_KEY", { val: leaky }],
      ["OK_KEY", { value: 5 }],
      ["OK_KEY", {}],
      ["OK_KEY", { value: leaky, key: "OTHER" }],
      ["has-dash", { value: leaky }],
    ] as const) {
      const res = await put(key, body);
      expect(res.status, `${key} ${JSON.stringify(body).slice(0, 40)}`).toBe(400);
      expect(await res.text()).not.toContain(leaky);
    }
  });

  it("removes one target's entry or every entry of a name, and says when there is none", async () => {
    const t = await mint(["env:write", "env:read"]);
    for (const target of ["production", "preview"]) {
      await setEnvVar(me.id, projectId, { key: "TMP_VAR", value: "tmp", target });
    }
    const del = (q: string) => run(deleteEnvRoute, req(`/projects/${projectId}/env/TMP_VAR${q}`, { secret: t.secret, method: "DELETE", body: { confirmName: "TMP_VAR" } }), { projectId, key: "TMP_VAR" });
    const one = await del("?target=preview");
    expect(one.status).toBe(200);
    expect((await one.json()).deleted).toEqual([{ key: "TMP_VAR", target: "preview" }]);
    expect(await revealEnvVar(projectId, "TMP_VAR", "production")).toBe("tmp");
    const rest = await del("");
    expect((await rest.json()).deleted).toEqual([{ key: "TMP_VAR", target: "production" }]);
    expect((await del("")).status).toBe(404);
    expect((await del("?target=nope")).status).toBe(400);
    const entries = (await auditRows("env.delete")).filter((r) => r.meta?.token === t.id);
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(entries[0].meta).toMatchObject({ name: "TMP_VAR", via: "api" });
    // The other variables are untouched.
    expect(await revealEnvVar(projectId, "API_KEY", "production")).toBe(ENV_SECRET);
  });
});

// ------------------------------------------------------------------- domains

describe("domains", () => {
  it("adds a domain with instructions, audits it with the token, and refuses a repeat", async () => {
    const t = await mint(["domains:write", "domains:read"]);
    const body = { serverId: myServerId, domain: "Docs.Example.com", port: 3000, projectId };
    const res = await run(addDomainRoute, req("/domains", { secret: t.secret, method: "POST", body }));
    expect(res.status).toBe(201);
    const out = await res.json();
    expect(out.domain).toMatchObject({ domain: "docs.example.com", status: "pending", port: 3000, projectId, serverId: myServerId, cname: "sam-more.hackclub.app" });
    expect(out.instructions.cname).toEqual({ name: "docs.example.com", value: "sam-more.hackclub.app" });
    expect(out.instructions.steps.length).toBeGreaterThan(1);

    const [entry] = (await auditRows("domain.add")).filter((r) => r.meta?.token === t.id);
    expect(entry.meta).toMatchObject({ domain: "docs.example.com", via: "api" });

    expect((await run(addDomainRoute, req("/domains", { secret: t.secret, method: "POST", body }))).status).toBe(409);
    const listed = await (await run(listDomainsRoute, req("/domains", { secret: t.secret }))).json();
    expect(listed.domains.map((d: { domain: string }) => d.domain)).toContain("docs.example.com");

    for (const bad of [
      { ...body, domain: "http://x.example.com" },
      { ...body, domain: "10.0.0.1" },
      { ...body, domain: "localhost" },
      { ...body, port: 0 },
      { ...body, port: 70000 },
      { ...body, domain: "ok2.example.com", extra: 1 },
      { serverId: myServerId },
    ]) {
      expect((await run(addDomainRoute, req("/domains", { secret: t.secret, method: "POST", body: bad }))).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("verifies DNS and the app, records the status, and reports a skipped app check", async () => {
    const secret = await token(["domains:write", "domains:read"]);
    const verify = () => run(verifyDomainRoute, req(`/domains/${domainId}/verify`, { secret, method: "POST" }), { domainId });

    vi.mocked(dns.resolveCname).mockResolvedValue(["wrong.example.net"]);
    const bad = await (await verify()).json();
    expect(bad).toMatchObject({ status: "invalid", app: { skipped: true, certificateVerified: false, answers: [] } });
    expect(bad.reason).toContain("sam-more.hackclub.app");
    expect(runAppCheck).not.toHaveBeenCalled();

    vi.mocked(dns.resolveCname).mockResolvedValue(["sam-more.hackclub.app."]);
    vi.mocked(runAppCheck).mockResolvedValue({
      certificateVerified: true,
      certificateLabel: "Certificate verified",
      answers: [{ path: "/", statusCode: 200, ok: true, message: "Answers with HTTP 200" }],
      problem: null,
    });
    const good = await (await verify()).json();
    expect(good).toMatchObject({ status: "valid", reason: null, app: { skipped: false, certificateVerified: true, answers: [{ statusCode: 200 }], problem: null } });
    const listed = await (await run(listDomainsRoute, req("/domains", { secret }))).json();
    expect(listed.domains.find((d: { id: string }) => d.id === domainId).status).toBe("valid");
    expect(sshWasUsed()).toBe(false);
  });

  it("removes a domain and audits it with the token", async () => {
    const t = await mint(["domains:write"]);
    const added = await (await run(addDomainRoute, req("/domains", { secret: t.secret, method: "POST", body: { serverId: myServerId, domain: "gone.example.com", port: 3000 } }))).json();
    const res = await run(removeDomainRoute, req(`/domains/${added.domain.id}`, { secret: t.secret, method: "DELETE" }), { domainId: added.domain.id });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: true, domainId: added.domain.id });
    expect(await ctx.db.select().from(schema.domains).where(eq(schema.domains.id, added.domain.id))).toHaveLength(0);
    expect((await auditRows("domain.remove")).some((r) => r.meta?.token === t.id && r.meta?.domain === "gone.example.com")).toBe(true);
    expect((await run(removeDomainRoute, req(`/domains/${added.domain.id}`, { secret: t.secret, method: "DELETE" }), { domainId: added.domain.id })).status).toBe(404);
  });
});

// ----------------------------------------------------------------- deploy hook

describe("the deploy hook", () => {
  it("returns the URL once, when it is made, and never again", async () => {
    const t = await mint(["deployments:write", "projects:read", "deployments:read"]);
    const first = await run(rotateHookRoute, req(`/projects/${projectId}/hook/rotate`, { secret: t.secret, method: "POST", body: { confirmName: "App" } }), { projectId });
    expect(first.status).toBe(201);
    const { hook } = await first.json();
    expect(hook.url).toMatch(/^http:\/\/localhost:3000\/api\/hooks\/deploy\/ndh_[A-Za-z0-9_-]+$/);
    const hookToken = hook.url.split("/").pop() as string;
    // Only a hash is stored.
    const row = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get();
    expect(row!.hookHash).toBe(sha256Hex(hookToken));
    expect(JSON.stringify(row)).not.toContain(hookToken);

    const [entry] = (await auditRows("hook.create")).filter((r) => r.meta?.token === t.id);
    expect(entry.meta).toMatchObject({ via: "api" });
    expect(JSON.stringify(entry)).not.toContain(hookToken);

    // Nothing that reads afterwards shows it.
    const project = await run(listProjectsRoute, req("/projects", { secret: t.secret }));
    const after = await (await run(rotateHookRoute, req(`/projects/${projectId}/hook/rotate`, { secret: t.secret, method: "POST", body: { confirmName: "App" } }), { projectId })).json();
    expect(after.hook.url).not.toBe(hook.url);
    expect(await project.text()).not.toContain("ndh_");
    const replaced = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get();
    expect(replaced!.hookHash).toBe(sha256Hex(after.hook.url.split("/").pop()));
    expect(replaced!.hookHash).not.toBe(sha256Hex(hookToken));

    // The two hook responses are the only ones that carry a hook URL: take them out of the sweep.
    const urls = [hook.url, after.hook.url];
    for (let i = bodies.length - 1; i >= 0; i--) if (urls.some((u) => bodies[i].includes(u))) bodies.splice(i, 1);
    hookUrlsSeen.push(...urls);
  });

  it("revokes it, and is happy to revoke one that is not there", async () => {
    const t = await mint(["deployments:write"]);
    const res = await run(revokeHookRoute, req(`/projects/${projectId}/hook`, { secret: t.secret, method: "DELETE", body: { confirmName: "App" } }), { projectId });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ revoked: true, projectId });
    expect((await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get())!.hookHash).toBeNull();
    expect((await auditRows("hook.revoke")).some((r) => r.meta?.token === t.id)).toBe(true);
    expect((await run(revokeHookRoute, req(`/projects/${projectId}/hook`, { secret: t.secret, method: "DELETE", body: { confirmName: "App" } }), { projectId })).status).toBe(200);
  });
});

// ------------------------------------------------- notifications, alerts, status

describe("notifications, alerts and the status page", () => {
  it("says which service posts and when, never the webhook URL", async () => {
    const secret = await token(["notifications:read"]);
    const set = await (await run(notifyRoute, req(`/projects/${projectId}/notify`, { secret }), { projectId })).json();
    expect(set).toEqual({ notifications: { configured: true, kind: "discord", on: "failures" } });
    await ctx.db.insert(schema.projects).values({ ...(await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get())!, id: "plain-project", slug: "plain", name: "Plain", port: 3999, listenPort: 3999, notifyUrlEnc: null });
    const none = await (await run(notifyRoute, req("/projects/plain-project/notify", { secret }), { projectId: "plain-project" })).json();
    expect(none).toEqual({ notifications: { configured: false, kind: null, on: null } });
    await ctx.db.delete(schema.projects).where(eq(schema.projects.id, "plain-project"));
  });

  it("sends a test message through the real service, and fails plainly without a webhook", async () => {
    const secret = await token(["notifications:read"]);
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await run(notifyTestRoute, req(`/projects/${projectId}/notify/test`, { secret, method: "POST" }), { projectId });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ sent: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe(NOTIFY_URL);

      fetchMock.mockResolvedValueOnce(new Response("", { status: 404 }));
      const refused = await run(notifyTestRoute, req(`/projects/${projectId}/notify/test`, { secret, method: "POST" }), { projectId });
      expect(refused.status).toBe(502);
    } finally {
      vi.unstubAllGlobals();
    }
    const { id: bareId } = await createProject(me.id, { serverId: myServerId, name: "Bare", repoUrl: "https://github.com/sam/bare.git", runtime: "node", port: 3930 });
    const none = await run(notifyTestRoute, req(`/projects/${bareId}/notify/test`, { secret, method: "POST" }), { projectId: bareId });
    expect(none.status).toBe(400);
    await ctx.db.delete(schema.projects).where(eq(schema.projects.id, bareId));
  });

  it("reads alert thresholds, channels, mute state and recent events", async () => {
    const res = await run(alertsRoute, req(`/projects/${projectId}/alerts`, { secret: await token(["alerts:read"]) }), { projectId });
    expect(res.status).toBe(200);
    const { settings, history } = await res.json();
    expect(settings).toMatchObject({ diskPct: 90, memoryPct: 90, cpuPct: 90, channels: { down: true, deploy: true }, mute: { active: false, forever: false, until: null } });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ type: "down", message: "App is not answering", resolvedAt: null, muted: false });
  });

  it("reads the status page: unpublished, then published with its public URL", async () => {
    const secret = await token(["projects:read"]);
    const get = () => run(statusPageRoute, req(`/projects/${projectId}/status-page`, { secret }), { projectId });
    expect(await (await get()).json()).toEqual({ statusPage: { published: false, url: null } });
    const { url } = await enableStatusPage(me.id, projectId);
    expect(await (await get()).json()).toEqual({ statusPage: { published: true, url } });
    expect(url).toMatch(/^http:\/\/localhost:3000\/status\//);
  });
});

// --------------------------------------------------------- analytics, resources

describe("analytics and resource history", () => {
  it("returns totals, one entry per day, top pages and referrers for 1 to 90 days", async () => {
    const secret = await token(["analytics:read"]);
    const get = (q = "") => run(analyticsRoute, req(`/projects/${projectId}/analytics${q}`, { secret }), { projectId });
    const out = (await (await get()).json()).analytics;
    expect(out).toMatchObject({ days: 30, views: 3, visitors: 2 });
    expect(out.daily).toHaveLength(30);
    expect(out.pages[0]).toEqual({ path: "/", views: 2 });
    expect(out.referrers).toEqual([{ host: "news.example.org", views: 2 }]);
    expect((await (await get("?days=7")).json()).analytics.daily).toHaveLength(7);
    for (const bad of ["?days=0", "?days=91", "?days=x", "?days=1.5"]) expect((await get(bad)).status, bad).toBe(400);
  });

  it("returns server usage history as shares, oldest first, within the hour range, without opening SSH", async () => {
    const secret = await token(["resources:read"]);
    const get = (q = "") => run(usageHistoryRoute, req(`/servers/${myServerId}/usage/history${q}`, { secret }), { serverId: myServerId });
    const out = await (await get()).json();
    expect(out).toMatchObject({ serverId: myServerId, hours: 24, sampled: false });
    expect(out.points).toHaveLength(4);
    expect(out.points[0]).toMatchObject({ cpu: 0.25, mem: 0.25, disk: 0.1 });
    expect(out.points.map((p: { at: string }) => p.at)).toEqual([...out.points.map((p: { at: string }) => p.at)].sort());
    expect((await (await get("?hours=1")).json()).points.length).toBeGreaterThan(0);
    for (const bad of ["?hours=0", "?hours=169", "?hours=x"]) expect((await get(bad)).status, bad).toBe(400);
    expect(sshWasUsed()).toBe(false);
  });

  it("thins a long history to a readable size by averaging", async () => {
    const secret = await token(["resources:read"]);
    const server = (await createServer(me.id, "sam-big")).id;
    const now = Date.now();
    await ctx.db.insert(schema.usageSamples).values(
      Array.from({ length: 1200 }, (_, i) => ({ serverId: server, at: new Date(now - i * 60_000), cpuLoad: 1, cpus: 2, memUsedMb: 100, memTotalMb: 1000, diskUsedMb: null, diskTotalMb: null }))
    );
    const out = await (await run(usageHistoryRoute, req(`/servers/${server}/usage/history?hours=24`, { secret }), { serverId: server })).json();
    expect(out.sampled).toBe(true);
    expect(out.points.length).toBeLessThanOrEqual(500);
    expect(out.points[0].cpu).toBeCloseTo(0.5);
    expect(out.points[0].mem).toBeCloseTo(0.1);
    expect(out.points[0].disk).toBeNull();
  });

  it("returns a project's memory and CPU with now and peak", async () => {
    const out = (await (await run(projectResourcesRoute, req(`/projects/${projectId}/resources`, { secret: await token(["resources:read"]) }), { projectId })).json()).resources;
    expect(out).toMatchObject({ id: projectId, slug: "app", memPeakMb: 102, cpuPeakPercent: 7, restarts: 1 });
    expect(out.points).toHaveLength(3);
    expect(typeof out.points[0].at).toBe("string");
  });
});

// ---------------------------------------------------------- servers, inventory

describe("servers and the container inventory", () => {
  it("lists servers without key material or error text", async () => {
    const { servers } = await (await run(listServersRoute, req("/servers", { secret: await token(["container:read"]) }))).json();
    expect(servers.map((s: { id: string }) => s.id)).toContain(myServerId);
    expect(servers.map((s: { id: string }) => s.id)).not.toContain(theirServerId);
    expect(Object.keys(servers[0]).sort()).toEqual(["createdAt", "host", "id", "lastCheckedAt", "nestUsername", "status"]);
  });

  it("reads the container read-only, sets it against the projects, and leaves out command lines and paths", async () => {
    const secret = await token(["container:read"]);
    scriptReply = () => ({ code: 0, stdout: INVENTORY });
    const res = await run(inventoryRoute, req(`/servers/${myServerId}/inventory`, { secret }), { serverId: myServerId });
    expect(res.status).toBe(200);
    const { inventory } = await res.json();
    expect(inventory).toMatchObject({ serverId: myServerId, disk: { totalMb: 10240, usedMb: 4096 } });
    expect(inventory.projects.find((p: { slug: string }) => p.slug === "app")).toMatchObject({ serviceState: "running", folderKb: 2048 });
    expect(inventory.leftovers.map((l: { slug: string; kind: string }) => `${l.slug}:${l.kind}`).sort()).toEqual(["ghost:folder", "ghost:service"]);
    const text = JSON.stringify(inventory);
    expect(text).not.toContain(EXEC_SECRET);
    expect(text).not.toContain("/etc/systemd");
    expect(text).not.toContain("execStart");
    // One read-only script, nothing that writes or removes.
    expect(session.script).toHaveBeenCalledTimes(1);
    expect(String(session.script.mock.calls[0][0])).not.toMatch(/\brm\b|systemctl (stop|disable|restart)/);
  });

  it("turns an unreachable container into a plain error without its output", async () => {
    const secret = await token(["container:read"]);
    scriptReply = () => ({ code: 0, stdout: "garbage /home/sam/secret" });
    const res = await run(inventoryRoute, req(`/servers/${myServerId}/inventory`, { secret }), { serverId: myServerId });
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("/home/sam/secret");
  });
});

// ---------------------------------------------------------------------- activity

describe("the activity log", () => {
  it("returns the caller's entries newest first with readable labels, and says which came from a token", async () => {
    const t = await mint(["activity:read", "env:write"]);
    await run(setEnvRoute, req(`/projects/${projectId}/env/FROM_AGENT`, { secret: t.secret, method: "PUT", body: { value: "v" } }), { projectId, key: "FROM_AGENT" });
    const res = await run(activityRoute, req("/activity?limit=5", { secret: t.secret }));
    expect(res.status).toBe(200);
    const page = await res.json();
    expect(page.items.length).toBeLessThanOrEqual(5);
    const first = page.items[0];
    expect(first).toMatchObject({ action: "env.set", label: "Saved environment variable on", kind: "projects", target: { name: "App", gone: false }, viaToken: { name: "t" } });
    expect(first.fields).toEqual(expect.arrayContaining([{ label: "Variable", value: "FROM_AGENT" }]));
    expect(page.total).toBeGreaterThan(5);
    expect(page.nextCursor).toMatch(/^\d+\.\d+$/);
    const times = page.items.map((i: { at: string }) => i.at);
    expect(times).toEqual([...times].sort().reverse());
  });

  it("pages with the cursor and filters by kind and range", async () => {
    const secret = await token(["activity:read"]);
    const get = async (q: string) => (await run(activityRoute, req(`/activity${q}`, { secret }))).json();
    const a = await get("?limit=2");
    const b = await get(`?limit=2&cursor=${a.nextCursor}`);
    expect(b.items.map((i: { id: number }) => i.id)).not.toEqual(expect.arrayContaining([a.items[0].id]));
    expect(b.items[0].id).toBeLessThan(a.items[1].id);
    const projectsOnly = await get("?kind=projects&limit=100");
    expect(projectsOnly.items.every((i: { kind: string }) => i.kind === "projects")).toBe(true);
    const day = await get("?range=24h&limit=100");
    expect(day.items.length).toBeGreaterThan(0);
    for (const bad of ["?kind=everything", "?range=forever", "?limit=0", "?limit=101", "?cursor=abc", "?cursor=1.2.3"]) {
      expect((await run(activityRoute, req(`/activity${bad}`, { secret }))).status, bad).toBe(400);
    }
  });

  it("never shows another user's activity", async () => {
    const secret = await token(["activity:read"]);
    const otherToken = await mint(["activity:read"], other.id);
    await ctx.db.insert(schema.auditLog).values({ userId: other.id, action: "project.update", target: theirProjectId, meta: JSON.stringify({ fields: "port" }), at: new Date() });
    const mineOnly = await (await run(activityRoute, req("/activity?limit=100", { secret }))).json();
    expect(mineOnly.items.some((i: { target: { name: string } | null }) => i.target?.name === "Theirs")).toBe(false);
    const theirs = await (await run(activityRoute, req("/activity?limit=100", { secret: otherToken.secret }))).json();
    expect(theirs.items.some((i: { target: { name: string } | null }) => i.target?.name === "Theirs")).toBe(true);
    expect(theirs.items.some((i: { target: { name: string } | null }) => i.target?.name === "App")).toBe(false);
  });

  it("hides anything that looks like a secret in an entry's details", async () => {
    const secret = await token(["activity:read"]);
    await ctx.db.insert(schema.auditLog).values({
      userId: me.id,
      action: "project.update",
      target: projectId,
      meta: JSON.stringify({ fields: "port", webhookUrl: PLANTED_URL, apiToken: "egg_" + "a".repeat(40), note: PLANTED_URL, password: "hunter2" }),
      at: new Date(),
    });
    const text = await (await run(activityRoute, req("/activity?limit=5", { secret }))).text();
    for (const leak of ["PLANTEDWEBHOOKSECRET", "egg_aaaa", "hunter2"]) expect(text).not.toContain(leak);
  });
});

// ------------------------------------------------------------------ rate limits

describe("rate limits", () => {
  it("gives the SSH-style endpoints their own small bucket of 10 a minute, separate from reads and writes", async () => {
    const secret = await token(["resources:read", "env:read", "env:write"]);
    const call = () => run(usageHistoryRoute, req(`/servers/${myServerId}/usage/history`, { secret }), { serverId: myServerId });
    for (let i = 0; i < 10; i++) expect((await call()).status).toBe(200);
    const blocked = await call();
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect((await errorOf(blocked)).code).toBe("rate_limited");
    // Reads and writes are not affected.
    expect((await run(listEnvRoute, req(`/projects/${projectId}/env`, { secret }), { projectId })).status).toBe(200);
    expect((await run(listServersRoute, req("/servers", { secret: await token() }))).status).toBe(200);
  });

  it("shares the 120 a minute read bucket and the 30 a minute change bucket across the new endpoints", async () => {
    const reader = await token(["env:read", "projects:read"]);
    for (let i = 0; i < 60; i++) await run(listEnvRoute, req(`/projects/${projectId}/env`, { secret: reader }), { projectId });
    for (let i = 0; i < 60; i++) await run(statusPageRoute, req(`/projects/${projectId}/status-page`, { secret: reader }), { projectId });
    expect((await run(listEnvRoute, req(`/projects/${projectId}/env`, { secret: reader }), { projectId })).status).toBe(429);

    const writer = await token(["env:write"]);
    for (let i = 0; i < 30; i++) {
      expect((await run(setEnvRoute, req(`/projects/${projectId}/env/RATE_${i % 3}`, { secret: writer, method: "PUT", body: { value: "v" } }), { projectId, key: `RATE_${i % 3}` })).status).toBe(200);
    }
    const res = await run(deleteEnvRoute, req(`/projects/${projectId}/env/RATE_0`, { secret: writer, method: "DELETE" }), { projectId, key: "RATE_0" });
    expect(res.status).toBe(429);
  });
});

// ------------------------------------------------------------------- secrets

describe("secrets", () => {
  it("never appears in any response of any new endpoint", () => {
    expect(bodies.length).toBeGreaterThan(100);
    const secrets = [ENV_SECRET, NOTIFY_URL, NOTIFY_SECRET, EXEC_SECRET, "their-secret-value", ...issued, ...hookUrlsSeen.map((u) => u.split("/").pop() as string)];
    for (const body of bodies) {
      for (const secret of secrets) expect(body.includes(secret), `a response contained ${secret.slice(0, 12)}...`).toBe(false);
    }
  });

  it("never appears in the audit log", async () => {
    const rows = JSON.stringify(await ctx.db.select().from(schema.auditLog));
    for (const secret of [ENV_SECRET, NOTIFY_URL, NOTIFY_SECRET, ...issued, ...hookUrlsSeen.map((u) => u.split("/").pop() as string)]) {
      expect(rows.includes(secret)).toBe(false);
    }
  });
});
