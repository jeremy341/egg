import { describe, expect, it } from "vitest";
import { ENDPOINTS } from "@/server/api-v1";
import { Egg, type FetchInit, type FetchLike } from "./egg";
import { refusal } from "@/server/test/v1-refusal";

/**
 * The typed client must reach every endpoint of the public API. The server's own
 * list (`ENDPOINTS`, the one behind the HTTP routes, the OpenAPI document and the
 * MCP tools) is the source of truth: add an endpoint there and this file fails
 * until the client has a method for it and it is listed below.
 */

type Call = { url: string; init: FetchInit };

const PARAMS: Record<string, string> = {
  projectId: "P",
  planId: "PLAN",
  deploymentId: "D",
  environmentId: "ENV",
  serverId: "S",
  domainId: "DOM",
  sessionId: "SESS",
  key: "KEY",
  target: "production",
  webhookId: "HOOK",
  credentialId: "CRED",
  runId: "RUN",
  channelId: "HOOK",
  ruleId: "RULE",
  deliveryId: "DEL",
  serviceId: "SVC",
  orgId: "ORG",
  userId: "USER",
  fingerprint: "FP",
  jobId: "JOB",
  crashId: "CRASH",
  containerId: "CID",
  setId: "SET",
  installationId: "123",
  id: "COL",
  service: "web",
  registry: "ghcr.io",
  name: "NAME",
  groupId: "CE",
  destinationId: "DEST",
  databaseId: "DB",
};

function recorder() {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => "{}" };
  };
  return { fetch, calls, nest: new Egg({ token: "egg_testtesttest", baseUrl: "https://x.test", fetch }) };
}

type Call$ = (nest: Egg) => Promise<unknown>;

// These routes are covered by their dedicated HTTP handlers: the metrics
// response is Prometheus text, and archive uploads need a raw gzip request body.
const NON_JSON_CLIENT_ENDPOINTS = new Set(["get_prometheus_metrics", "deploy_project_archive"]);
const CLIENT_ENDPOINTS = ENDPOINTS.filter((e) => !NON_JSON_CLIENT_ENDPOINTS.has(e.id));

/** One call per JSON endpoint id. A new endpoint without a line here fails the test below. */
const CLIENT_CALLS: Record<string, Call$> = {
  get_me: (n) => n.me(),
  list_projects: (n) => n.listProjects(),
  get_project: (n) => n.getProject("P"),
  list_project_templates: (n) => n.listProjectTemplates(),
  create_project: (n) =>
    n.createProject({ serverId: "S", name: "App", repoUrl: "https://github.com/a/b.git", runtime: "node", port: 3000 }),
  create_project_from_template: (n) => n.createProjectFromTemplate({ template: "static-vite", serverId: "S" }),
  update_project: (n) => n.updateProject("P", { autoDeploy: false }),
  list_project_move_destinations: (n) => n.listProjectMoveDestinations("P"),
  preview_project_move: (n) => n.previewProjectMove("P", null),
  move_project: (n) => n.moveProject("P", null, "0".repeat(64)),
  find_running_app: (n) => n.findRunningApp("P"),
  plan_app_import: (n) => n.planAppImport("P", { unit: "demo.service", candidateId: "D" }),
  get_app_import_status: (n) => n.getAppImportStatus("P", "PLAN"),
  delete_project: (n) => n.deleteProject("P", "Name"),
  list_deployments: (n) => n.listDeployments("P"),
  get_project_usage: (n) => n.getProjectUsage("P", { window: "24h" }),
  get_usage: (n) => n.getUsage({ window: "30d" }),
  get_project_usage_recommendations: (n) => n.getProjectUsageRecommendations("P", { window: "7d" }),
  get_project_resource_limits: (n) => n.getProjectResourceLimits("P"),
  set_project_resource_limits: (n) => n.setProjectResourceLimits("P", { cpuCores: 1.5, memoryLimitMb: 1024 }),
  deploy_branch: (n) => n.deploy("P"),
  deploy_from_github_url: (n) => n.deployFromGithubUrl("P", "https://github.com/a/b"),
  redeploy: (n) => n.redeploy("D"),
  cancel_deployment: (n) => n.cancelDeployment("D"),
  rollback_deployment: (n) => n.rollback("D"),
  get_rollout: (n) => n.rollout("D", { wait: true }),
  restart_service: (n) => n.restartService("P"),
  get_deployment: (n) => n.getDeployment("D"),
  get_deployment_metrics: (n) => n.getDeploymentMetrics("D", { hours: 24 }),
  get_deployment_logs: (n) => n.getDeploymentLogs("D"),
  list_releases: (n) => n.listReleases("P"),
  analyze_deployment_resources: (n) => n.analyzeDeploymentResources("D"),
  get_deployment_volumes: (n) => n.getDeploymentVolumes("D"),
  get_logs: (n) => n.getLogs("P"),
  list_crash_events: (n) => n.listCrashEvents("P"),
  get_crash_event: (n) => n.getCrashEvent("P", "CE"),
  list_domains: (n) => n.listDomains(),
  add_domain: (n) => n.addDomain({ serverId: "S", domain: "app.example.com", port: 3000, projectId: "P" }),
  verify_domain: (n) => n.verifyDomain("DOM"),
  remove_domain: (n) => n.removeDomain("DOM"),
  get_server_usage: (n) => n.getServerUsage("S"),
  get_resource_history: (n) => n.getUsageHistory("S"),
  get_project_resources: (n) => n.getProjectResources("P"),
  get_resource_quota: (n) => n.getResourceQuota("P"),
  list_servers: (n) => n.listServers(),
  get_container_inventory: (n) => n.getContainerInventory("S"),
  list_project_containers: (n) => n.listProjectContainers("P"),
  get_project_container: (n) => n.getProjectContainer("P", "CID"),
  get_project_health: (n) => n.getProjectHealth("P"),
  list_env_vars: (n) => n.listEnvNames("P"),
  get_env_vars: (n) => n.getEnvVars("P"),
  set_env_var: (n) => n.setEnvVar("P", "KEY", { value: "v" }),
  set_env_var_secret: (n) => n.setEnvVarSecret("P", "KEY", "production", { secret: false }),
  delete_env_var: (n) => n.deleteEnvVar("P", "KEY"),
  rotate_deploy_hook: (n) => n.rotateDeployHook("P", "Name"),
  revoke_deploy_hook: (n) => n.revokeDeployHook("P", "Name"),
  get_notifications: (n) => n.getNotifications("P"),
  get_instance_flags: (n) => n.getInstanceFlags(),
  get_instance_status: (n) => n.getInstanceStatus(),
  set_instance_flag: (n) => n.setInstanceFlag("announcement", "Maintenance window"),
  get_smtp_settings: (n) => n.getSmtpSettings(),
  save_smtp_settings: (n) => n.saveSmtpSettings({ host: "smtp.example.com", port: 587, username: null, fromAddress: "noreply@example.com", secure: false }),
  test_notification: (n) => n.testNotification("P"),
  get_alerts: (n) => n.getAlerts("P"),
  list_alert_rules: (n) => n.listAlertRules("P"),
  create_alert_rule: (n) => n.createAlertRule("P", { name: "Rule", metric: "cpu", threshold: 80 }),
  update_alert_rule: (n) => n.updateAlertRule("P", "RULE", { threshold: 90 }),
  delete_alert_rule: (n) => n.deleteAlertRule("P", "RULE"),
  list_notification_destinations: (n) => n.listNotificationDestinations(),
  create_notification_destination: (n) =>
    n.createNotificationDestination({ name: "Chan", kind: "discord", url: "https://discord.com/api/webhooks/1/2" }),
  update_notification_destination: (n) => n.updateNotificationDestination("DEST", { name: "Chan" }),
  delete_notification_destination: (n) => n.deleteNotificationDestination("DEST"),
  test_notification_destination: (n) => n.testNotificationDestination("DEST"),
  replay_destination_events: (n) => n.replayNotificationDestination("DEST", { limit: 5, since: "2026-11-05T12:00:00.000Z" }),
  list_project_notification_destinations: (n) => n.listProjectNotificationDestinations("P"),
  set_project_notification_destination: (n) => n.setProjectNotificationDestination("P", "DEST", { events: ["alerts"] }),
  remove_project_notification_destination: (n) => n.removeProjectNotificationDestination("P", "DEST"),
  get_status_page: (n) => n.getStatusPage("P"),
  get_analytics: (n) => n.getAnalytics("P"),
  get_activity: (n) => n.getActivity(),
  get_changes: (n) => n.getChanges("P"),
  terminal_status: (n) => n.terminalStatus("P"),
  terminal_open: (n) => n.terminalOpen("P"),
  terminal_send: (n) => n.terminalSend("P", "SESS", "ls\n"),
  terminal_read: (n) => n.terminalRead("P", "SESS"),
  terminal_resize: (n) => n.terminalResize("P", "SESS", { cols: 100, rows: 30 }),
  terminal_close: (n) => n.terminalClose("P", "SESS"),
  list_files: (n) => n.listFiles("P"),
  read_file: (n) => n.readFile("P", "shared/a.txt"),
  download_file: (n) => n.downloadFile("P", "shared/a.bin"),
  write_file: (n) => n.writeFile("P", { path: "shared/a.txt", content: "hi" }),
  make_folder: (n) => n.makeFolder("P", "shared/new"),
  rename_file: (n) => n.renameFile("P", { from: "shared/a", to: "shared/b" }),
  delete_file: (n) => n.deleteFile("P", "shared/a"),
  get_audit_log: (n) => n.getAuditLog(),
  list_registry_credentials: (n) => n.listRegistryCredentials(),
  set_registry_credential: (n) => n.setRegistryCredential({ host: "ghcr.io" }),
  delete_registry_credential: (n) => n.deleteRegistryCredential("CRED", { confirmName: "ghcr.io" }),
  start_deployment: (n) => n.startDeployment("D"),
  stop_deployment: (n) => n.stopDeployment("D"),
  restart_deployment: (n) => n.restartDeployment("D"),
  scale_deployment: (n) => n.scaleDeployment("D", { memoryMb: 512 }),
  get_volumes: (n) => n.getVolumes("D"),
  get_job_run: (n) => n.getJobRun("P", "JOB", "RUN"),
  cancel_job_run: (n) => n.cancelJobRun("P", "JOB", "RUN"),
  replace_job_steps: (n) => n.replaceJobSteps("P", "JOB", { steps: [] }),
  get_build_logs: (n) => n.getBuildLogs("D"),
  get_build_history: (n) => n.getBuildHistory("P"),
  get_killed_container_logs: (n) => n.getKilledContainerLogs("P"),
  list_crash_reports: (n) => n.listCrashReports("P"),
  get_crash_report: (n) => n.getCrashReport("CRASH"),
  get_repo_branches: (n) => n.getRepoBranches("acme/site", { installation: 1701, limit: 10 }),
  get_repo_contents: (n) => n.getRepoContents(),
  get_repo_dockerfiles: (n) => n.getRepoDockerfiles("acme/site", { installation: 1701, ref: "main" }),
  detect_repo_config: (n) => n.detectRepoConfig("sam/app", { installation: 1 }),
  list_github_deploy_targets: (n) => n.listGithubDeployTargets(),
  get_notification_channel: (n) => n.getNotificationChannel("HOOK"),
  update_notification_channel: (n) => n.updateNotificationChannel("HOOK", {}),
  delete_notification_channel: (n) => n.deleteNotificationChannel("HOOK", "hooks.example.com"),
  update_notification_rule: (n) => n.updateNotificationRule("HOOK", "RULE", {}),
  delete_notification_rule: (n) => n.deleteNotificationRule("HOOK", "RULE"),
  list_notification_deliveries: (n) => n.listNotificationDeliveries("HOOK"),
  replay_notification_channel: (n) => n.replayNotificationChannel("HOOK", "DEL"),
  get_auto_deploy_status: (n) => n.getAutoDeployStatus("P"),
  enable_auto_deploy: (n) => n.enableAutoDeploy("P"),
  disable_auto_deploy: (n) => n.disableAutoDeploy("P"),
  get_ingress: (n) => n.getIngress("DOM"),
  update_ingress: (n) => n.updateIngress("DOM", {}),
  get_ingress_protection: (n) => n.getIngressProtection("DOM"),
  set_ingress_protection: (n) => n.setIngressProtection("DOM", {}),
  find: (n) => n.find("demo"),
  search_logs: (n) => n.searchLogs("P", "error"),
  get_log_context: (n) => n.getLogContext("P", 1),
  list_deployment_errors: (n) => n.listDeploymentErrors("P"),
  triage_deployment_error: (n) => n.triageDeploymentError("P", "FP", {}),
  diagnose_deployment: (n) => n.diagnoseDeployment("D"),
  get_deployment_next_steps: (n) => n.getDeploymentNextSteps("D"),
  list_github_repos: (n) => n.listGithubRepos(123),
  get_github_status: (n) => n.getGithubStatus(),
  add_env_vars: (n) => n.addEnvVars("P", { variables: [] }),
  set_env_vars: (n) => n.setEnvVars("P", { variables: [] }),
  delete_env_vars: (n) => n.deleteEnvVars("P", { keys: [] }),
  list_deploy_webhook_tokens: (n) => n.listDeployWebhookTokens("P"),
  list_jobs: (n) => n.listJobs("P"),
  get_job: (n) => n.getJob("P", "JOB"),
  create_job: (n) => n.createJob("P", { name: "Cleanup", schedule: "0 * * * *", command: "true" }),
  update_job: (n) => n.updateJob("P", "JOB", {}),
  run_job: (n) => n.runJob("P", "JOB", "Name"),
  list_job_runs: (n) => n.listJobRuns("P", "JOB"),
  get_job_run_logs: (n) => n.getJobRunLogs("P", "JOB", "RUN"),
  delete_job: (n) => n.deleteJob("P", "JOB", "Name"),
  list_notification_channels: (n) => n.listNotificationChannels(),
  create_notification_channel: (n) => n.createNotificationChannel({}),
  list_notification_rules: (n) => n.listNotificationRules(),
  create_notification_rule: (n) => n.createNotificationRule("HOOK", {}),
  test_notification_channel: (n) => n.testNotificationChannel("HOOK"),
  create_deployment: (n) => n.createDeployment({}),
  delete_deployment: (n) => n.deleteDeployment("D", "Name"),
  rename_deployment: (n) => n.renameDeployment("D", { name: "App" }),
  retry_deployment_apply: (n) => n.retryDeploymentApply("D"),
  update_deployment_build_config: (n) => n.updateDeploymentBuildConfig("D", {}),
  update_deployment_health_check: (n) => n.updateDeploymentHealthCheck("D", {}),
  update_deployment_image: (n) => n.updateDeploymentImage("D", {}),
  update_deployment_pull_policy: (n) => n.updateDeploymentPullPolicy("D", {}),
  update_deployment_resources: (n) => n.updateDeploymentResources("D", {}),
  update_deployment_strategy: (n) => n.updateDeploymentStrategy("D", {}),
  update_deployment_volumes: (n) => n.updateDeploymentVolumes("D", {}),
  update_deployment_github_repo: (n) => n.updateDeploymentGithubRepo("D", {}),
  list_services: (n) => n.listServices(),
  update_service: (n) => n.updateService("SVC", {}),
  list_environments: (n) => n.listEnvironments(),
  create_environment: (n) => n.createEnvironment({}),
  rename_environment: (n) => n.renameEnvironment("ENV", {}),
  delete_environment: (n) => n.deleteEnvironment("ENV", "Staging"),
  set_default_environment: (n) => n.setDefaultEnvironment("ENV"),
  get_shared_env_vars: (n) => n.getSharedEnvVars("ENV"),
  add_shared_env_vars: (n) => n.addSharedEnvVars("ENV", {}),
  set_shared_env_vars: (n) => n.setSharedEnvVars("ENV", {}),
  delete_shared_env_vars: (n) => n.deleteSharedEnvVars("ENV", {}),
  create_service: (n) => n.createService({}),
  delete_service: (n) => n.deleteService("SVC", "Public service"),
  set_service_exposure: (n) => n.setServiceExposure("SVC", {}),
  set_service_port_public: (n) => n.setServicePortPublic("SVC", {}),
  get_compose_stack: (n) => n.getComposeStack("P"),
  list_compose_stacks: (n) => n.listComposeStacks(),
  list_compose_releases: (n) => n.listComposeReleases("P"),
  redeploy_compose_stack: (n) => n.redeployComposeStack("P"),
  list_organizations: (n) => n.listOrganizations(),
  get_organization: (n) => n.getOrganization("ORG"),
  get_org_scim_token: (n) => n.getOrgScimToken("ORG"),
  set_org_scim_token: (n) => n.setOrgScimToken("ORG"),
  revoke_org_scim_token: (n) => n.revokeOrgScimToken("ORG"),
  get_member_resource_quota: (n) => n.getMemberResourceQuota("ORG", "USER"),
  set_member_resource_quota: (n) => n.setMemberResourceQuota("ORG", "USER", { cpuCores: 1 }),
  get_image_history: (n) => n.getImageHistory("P"),
  list_build_runs: (n) => n.listBuildRuns("P"),
  get_deploy_verdict: (n) => n.getDeployVerdict("D"),
  get_deployment_http_metrics: (n) => n.getDeploymentHttpMetrics("D"),
  get_request_stats: (n) => n.getRequestStats("P"),
  get_anomalies: (n) => n.getAnomalies("P"),
  get_attack_signals: (n) => n.getAttackSignals("P"),
  get_resource_recommendation: (n) => n.getResourceRecommendation("P"),
  get_observability_link: (n) => n.getObservabilityLink("P"),
  get_deployment_rollout: (n) => n.getDeploymentRollout("D"),
  update_domain: (n) => n.updateDomainSettings("DOM", { port: 4000 }),
  create_status_collection: (n) => n.createStatusCollection({ name: "Status", projectIds: ["P"] }),
  list_status_collections: (n) => n.listStatusCollections(),
  update_status_collection: (n) => n.updateStatusCollection("COL", { published: true }),
  delete_status_collection: (n) => n.deleteStatusCollection("COL"),
  get_deploy_hook: (n) => n.getDeployHook("P"),
  get_build_credentials: (n) => n.getBuildCredentials("P"),
  create_build_credentials: (n) => n.createBuildCredentials("P"),
  revoke_build_credentials: (n) => n.revokeBuildCredentials("P"),
  export_env_placeholders: (n) => n.exportEnvPlaceholders("P"),
  list_env_sets: (n) => n.listEnvSets(),
  create_env_set: (n) => n.createEnvSet({ name: "Shared" }),
  update_env_set: (n) => n.updateEnvSet("SET", { name: "Shared" }),
  delete_env_set: (n) => n.deleteEnvSet("SET", "Shared"),
  list_env_set_vars: (n) => n.listEnvSetVars("SET"),
  set_env_set_var: (n) => n.setEnvSetVar("SET", "KEY", { value: "v" }),
  delete_env_set_var: (n) => n.deleteEnvSetVar("SET", "KEY"),
  get_scheduled_job_logs: (n) => n.getScheduledJobLogs("P", "JOB"),
  cancel_scheduled_job: (n) => n.cancelScheduledJob("P", "JOB"),
  list_github_installations: (n) => n.listGithubInstallations(),
  list_github_branches: (n) => n.listGithubBranches(123, "owner/repo"),
  list_github_installation_repos: (n) => n.listGithubInstallationRepos(123),
  get_resource_overview: (n) => n.getResourceOverview(),
  get_service_status: (n) => n.getServiceStatus("P"),
  list_containers: (n) => n.listContainers("P"),
  get_workload_health: (n) => n.getWorkloadHealth("P", "web"),
  get_workload_logs: (n) => n.getWorkloadLogs("P", "web"),
  import_score_project: (n) => n.importScoreProject({ scoreYaml: "score", serverId: "S", repoUrl: "https://github.com/a/b.git" }),
  list_project_registry_credentials: (n) => n.listProjectRegistryCredentials("P"),
  set_project_registry_credential: (n) => n.setProjectRegistryCredential("P", "ghcr.io", { username: "robot", secret: "secret" }),
  delete_project_registry_credential: (n) => n.deleteProjectRegistryCredential("P", "ghcr.io"),
  list_build_secrets: (n) => n.listBuildSecrets("P"),
  set_build_secret: (n) => n.setBuildSecret("P", "NAME", { value: "v" }),
  delete_build_secret: (n) => n.deleteBuildSecret("P", "NAME"),
  get_notification_email_prefs: (n) => n.getNotificationEmailPrefs(),
  set_notification_email_prefs: (n) => n.setNotificationEmailPrefs({ alerts: true }),
  list_org_registry_credentials: (n) => n.listOrgRegistryCredentials("ORG"),
  set_org_registry_credential: (n) => n.setOrgRegistryCredential("ORG", "ghcr.io", { username: "robot", secret: "secret" }),
  delete_org_registry_credential: (n) => n.deleteOrgRegistryCredential("ORG", "ghcr.io"),
  list_security_findings: (n) => n.listSecurityFindings("P"),
  scan_security_findings: (n) => n.scanSecurityFindings("P"),
  scan_project_image: (n) => n.scanProjectImage("P", { imageRef: "alpine:3.20" }),
  list_project_image_scans: (n) => n.listProjectImageScans("P"),
  list_databases: (n) => n.listDatabases(),
  get_database: (n) => n.getDatabase("DB"),
  create_database: (n) => n.createDatabase({ serverId: "S", engine: "postgres" }),
  update_database: (n) => n.updateDatabase("DB", { projectId: null }),
  start_database: (n) => n.startDatabase("DB"),
  stop_database: (n) => n.stopDatabase("DB"),
  list_database_backups: (n) => n.listDatabaseBackups("DB"),
  backup_database: (n) => n.backupDatabase("DB"),
  restore_database: (n) => n.restoreDatabase("DB", { file: "postgres-x.dump", confirmName: "db" }),
  delete_database: (n) => n.deleteDatabase("DB", { confirmName: "db" }),
};

function expectedPath(template: string): string {
  return template.replace(/\{([^}]+)\}/g, (_, name: string) => {
    const value = PARAMS[name];
    if (!value) throw new Error(`Add a sample value for the path parameter {${name}} to PARAMS.`);
    return value;
  });
}

describe("the typed client covers the whole public API", () => {
  it("has a client call for every JSON endpoint, and keeps raw-only routes out", () => {
    const rawOnly = ENDPOINTS.filter((e) => NON_JSON_CLIENT_ENDPOINTS.has(e.id)).map((e) => e.id).sort();
    expect(rawOnly).toEqual(["deploy_project_archive", "get_prometheus_metrics"]);
    const ids = CLIENT_ENDPOINTS.map((e) => e.id).sort();
    expect(Object.keys(CLIENT_CALLS).sort()).toEqual(ids);
  });

  it.each(CLIENT_ENDPOINTS.map((e) => [e.id, e.method, e.path] as const))("%s uses %s %s", async (id, method, path) => {
    const { nest, calls } = recorder();
    await CLIENT_CALLS[id](nest);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.method).toBe(method);
    expect(new URL(calls[0].url).pathname).toBe(`/api/v1${expectedPath(path)}`);
  });
});

describe("request bodies and queries of the newer calls", () => {
  it("sends the required GitHub repository selectors", async () => {
    const { nest, calls } = recorder();
    await nest.getRepoBranches("acme/site", { installation: 1701, limit: 10 });
    await nest.getRepoDockerfiles("acme/site", { installation: 1701, ref: "main" });
    expect(calls.map((call) => call.url.replace("https://x.test/api/v1", ""))).toEqual([
      "/github/branches?installation=1701&repo=acme%2Fsite&limit=10",
      "/github/dockerfiles?installation=1701&repo=acme%2Fsite&ref=main",
    ]);
  });

  it("forwards raw API request inputs through the authenticated transport", async () => {
    const { nest, calls } = recorder();
    await nest.rawRequest("POST", "/deployments", { dryRun: true }, { branch: "main" });
    expect(calls[0].url).toBe("https://x.test/api/v1/deployments?dryRun=true");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers.Authorization).toBe("Bearer egg_testtesttest");
    expect(JSON.parse(calls[0].init.body!)).toEqual({ branch: "main" });
  });

  it("sends confirmation names when deleting a channel or service", async () => {
    const { nest, calls } = recorder();
    await nest.deleteNotificationChannel("HOOK", "hooks.example.com");
    await nest.deleteService("SVC", "Public service");
    expect(calls.map((call) => call.init.method)).toEqual(["DELETE", "DELETE"]);
    expect(calls.map((call) => JSON.parse(call.init.body!))).toEqual([
      { confirmName: "hooks.example.com" },
      { confirmName: "Public service" },
    ]);
  });

  it("sends the body of create, update, env and file calls as JSON", async () => {
    const { nest, calls } = recorder();
    await nest.setEnvVar("P", "A B", { value: "secret", target: "preview" });
    await nest.writeFile("P", { path: "shared/a.txt", content: "hi", overwrite: true });
    await nest.updateProject("P", { port: 4000 });
    await nest.terminalOpen("P", { cols: 120, rows: 40 });
    await nest.setProjectResourceLimits("P", { cpuCores: null, memoryLimitMb: 1024 });
    await nest.replayNotificationDestination("DEST", { limit: 5, since: "2026-11-05T12:00:00.000Z" });
    expect(calls[0].url).toBe("https://x.test/api/v1/projects/P/env/A%20B");
    expect(JSON.parse(calls[0].init.body!)).toEqual({ value: "secret", target: "preview" });
    expect(JSON.parse(calls[1].init.body!)).toEqual({ path: "shared/a.txt", content: "hi", overwrite: true });
    expect(JSON.parse(calls[2].init.body!)).toEqual({ port: 4000 });
    expect(JSON.parse(calls[3].init.body!)).toEqual({ cols: 120, rows: 40 });
    expect(JSON.parse(calls[4].init.body!)).toEqual({ cpuCores: null, memoryLimitMb: 1024 });
    expect(JSON.parse(calls[5].init.body!)).toEqual({ limit: 5, since: "2026-11-05T12:00:00.000Z" });
  });

  it("names search, log context and repository settings as the API reads them", async () => {
    const { nest, calls } = recorder();
    await nest.find("shop");
    await nest.getLogContext("P", "2026-01-02T03:04:05Z");
    await nest.detectRepoConfig("sam/app", { installation: 7 });
    expect(
      calls.map((call) => refusal({ method: call.init.method, path: new URL(call.url).pathname, search: new URL(call.url).search }))
    ).toEqual([null, null, null]);
  });

  it("sends flags and paths as query strings, and leaves out what was not given", async () => {
    const { nest, calls } = recorder();
    await nest.deleteProject("P", "Name");
    await nest.deleteProject("P", "Name", { removeFromServer: true });
    await nest.deleteEnvVar("P", "KEY", { target: "production" });
    await nest.deleteFile("P", "shared/dir", { recursive: true });
    await nest.listFiles("P", { path: "shared" });
    await nest.terminalRead("P", "SESS", { since: 12 });
    expect(calls.map((c) => c.url.replace("https://x.test/api/v1", ""))).toEqual([
      "/projects/P",
      "/projects/P?removeFromServer=true",
      "/projects/P/env/KEY?target=production",
      "/projects/P/files?path=shared%2Fdir&recursive=true",
      "/projects/P/files?path=shared",
      "/projects/P/terminal/SESS/output?since=12",
    ]);
  });
});
