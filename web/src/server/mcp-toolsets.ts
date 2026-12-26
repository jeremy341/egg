import type { Principal } from "@/server/api-tokens";
import { HttpError } from "@/server/http";
import type { Endpoint } from "@/server/api-v1";

/** Query parameters and token scopes narrow the tool list; every call rechecks both. */

export const TOOLSETS = [
  "core",
  "deployments",
  "logs",
  "env",
  "projects",
  "domains",
  "hooks",
  "jobs",
  "notifications",
  "alerts",
  "servers",
  "analytics",
  "activity",
  "terminal",
  "files",
] as const;
export type Toolset = (typeof TOOLSETS)[number];

/** Every endpoint belongs to exactly one toolset. A test checks that none is left out. */
export const TOOLSET_OF: Record<string, Toolset> = {
  get_me: "core",
  find: "core",
  list_projects: "core",
  get_project: "core",
  get_deployment: "core",
  diagnose_deployment: "core",
  get_deployment_next_steps: "core",
  get_github_status: "core",
  list_github_repos: "core",

  list_deployments: "deployments",
  get_deployment_metrics: "deployments",
  get_rollout: "deployments",
  create_project: "deployments",
  deploy_branch: "deployments",
  deploy_from_github_url: "deployments",
  redeploy: "deployments",
  cancel_deployment: "deployments",
  rollback_deployment: "deployments",
  restart_service: "deployments",
  list_deployment_errors: "deployments",
  triage_deployment_error: "deployments",

  get_logs: "logs",
  get_deployment_logs: "logs",
  get_log_context: "logs",
  search_logs: "logs",

  list_env_vars: "env",
  get_env_vars: "env",
  set_env_var: "env",
  set_env_var_secret: "env",
  delete_env_var: "env",
  add_env_vars: "env",
  set_env_vars: "env",
  delete_env_vars: "env",
  list_build_secrets: "env",
  set_build_secret: "env",
  delete_build_secret: "env",
  get_notification_email_prefs: "notifications",
  set_notification_email_prefs: "notifications",
  list_org_registry_credentials: "deployments",
  set_org_registry_credential: "deployments",
  delete_org_registry_credential: "deployments",
  list_environments: "env",
  create_environment: "env",
  rename_environment: "env",
  delete_environment: "env",
  set_default_environment: "env",
  get_shared_env_vars: "env",
  add_shared_env_vars: "env",
  set_shared_env_vars: "env",
  delete_shared_env_vars: "env",

  update_project: "projects",
  list_project_move_destinations: "projects",
  preview_project_move: "projects",
  move_project: "projects",
  find_running_app: "projects",
  plan_app_import: "projects",
  get_app_import_status: "projects",
  delete_project: "projects",
  get_resource_quota: "projects",

  list_domains: "domains",
  add_domain: "domains",
  verify_domain: "domains",
  remove_domain: "domains",

  rotate_deploy_hook: "hooks",
  revoke_deploy_hook: "hooks",
  list_deploy_webhook_tokens: "hooks",

  get_alerts: "alerts",
  get_notifications: "alerts",
  test_notification: "alerts",

  create_job: "jobs",
  list_jobs: "jobs",
  get_job: "jobs",
  update_job: "jobs",
  run_job: "jobs",
  list_job_runs: "jobs",
  get_job_run_logs: "jobs",
  delete_job: "jobs",

  list_notification_channels: "notifications",
  create_notification_channel: "notifications",
  list_notification_rules: "notifications",
  create_notification_rule: "notifications",
  test_notification_channel: "notifications",

  list_servers: "servers",
  get_server_usage: "servers",
  get_project_resources: "servers",
  get_resource_history: "servers",
  get_container_inventory: "servers",

  get_analytics: "analytics",
  get_status_page: "analytics",

  get_activity: "activity",
  get_changes: "activity",

  terminal_status: "terminal",
  terminal_open: "terminal",
  terminal_send: "terminal",
  terminal_read: "terminal",
  terminal_resize: "terminal",
  terminal_close: "terminal",

  list_files: "files",
  read_file: "files",
  download_file: "files",
  write_file: "files",
  make_folder: "files",
  rename_file: "files",
  delete_file: "files",

  // Endpoints added in the second parity pass.
  get_audit_log: "activity",
  list_registry_credentials: "env",
  set_registry_credential: "env",
  delete_registry_credential: "env",
  list_project_registry_credentials: "deployments",
  set_project_registry_credential: "deployments",
  delete_project_registry_credential: "deployments",
  list_databases: "projects",
  get_database: "projects",
  create_database: "projects",
  update_database: "projects",
  start_database: "projects",
  stop_database: "projects",
  list_database_backups: "projects",
  backup_database: "projects",
  restore_database: "projects",
  delete_database: "projects",
  start_deployment: "deployments",
  stop_deployment: "deployments",
  restart_deployment: "deployments",
  scale_deployment: "deployments",
  get_volumes: "deployments",
  get_job_run: "jobs",
  cancel_job_run: "jobs",
  replace_job_steps: "jobs",
  get_build_logs: "logs",
  get_build_history: "logs",
  get_killed_container_logs: "logs",
  list_crash_reports: "logs",
  get_crash_report: "logs",
  get_repo_branches: "core",
  get_repo_contents: "core",
  get_repo_dockerfiles: "core",
  detect_repo_config: "core",
  list_github_deploy_targets: "core",
  get_notification_channel: "notifications",
  update_notification_channel: "notifications",
  delete_notification_channel: "notifications",
  update_notification_rule: "notifications",
  delete_notification_rule: "notifications",
  list_notification_deliveries: "notifications",
  replay_notification_channel: "notifications",
  get_auto_deploy_status: "deployments",
  enable_auto_deploy: "deployments",
  disable_auto_deploy: "deployments",
  get_ingress: "domains",
  update_ingress: "domains",
  get_ingress_protection: "domains",
  set_ingress_protection: "domains",

  // Third parity pass.
  list_services: "deployments",
  update_deployment_github_repo: "deployments",
  create_service: "deployments",
  update_service: "domains",
  delete_service: "deployments",
  set_service_exposure: "domains",
  set_service_port_public: "domains",
  create_deployment: "deployments",
  delete_deployment: "deployments",
  rename_deployment: "deployments",
  retry_deployment_apply: "deployments",
  update_deployment_build_config: "deployments",
  update_deployment_health_check: "deployments",
  update_deployment_image: "deployments",
  update_deployment_pull_policy: "deployments",
  update_deployment_resources: "deployments",
  update_deployment_strategy: "deployments",
  update_deployment_volumes: "deployments",
  get_compose_stack: "deployments",
  list_compose_stacks: "deployments",
  list_compose_releases: "deployments",
  list_releases: "deployments",
  analyze_deployment_resources: "deployments",
  get_deployment_volumes: "deployments",
  redeploy_compose_stack: "deployments",
  list_organizations: "core",
  get_organization: "core",
  get_org_scim_token: "core",
  set_org_scim_token: "core",
  revoke_org_scim_token: "core",
  get_member_resource_quota: "servers",
  set_member_resource_quota: "servers",
  get_image_history: "logs",
  list_build_runs: "logs",
  get_deploy_verdict: "deployments",
  get_deployment_http_metrics: "analytics",
  get_request_stats: "analytics",
  get_anomalies: "alerts",
  get_attack_signals: "alerts",
  get_resource_recommendation: "servers",
  get_observability_link: "analytics",

  // Project service container views.
  list_project_containers: "servers",
  get_project_container: "servers",
  get_project_health: "servers",

  // API expansion and compatibility routes added while preserving main's IDs.
  get_deployment_rollout: "deployments",
  export_env_placeholders: "env",
  update_domain: "domains",
  get_deploy_hook: "hooks",
  get_build_credentials: "deployments",
  create_build_credentials: "deployments",
  revoke_build_credentials: "deployments",
  get_service_status: "servers",
  get_resource_overview: "servers",
  get_scheduled_job_logs: "jobs",
  cancel_scheduled_job: "jobs",
  list_github_installations: "core",
  list_github_installation_repos: "core",
  list_github_branches: "core",
  list_containers: "servers",
  get_workload_health: "servers",
  get_workload_logs: "logs",
  list_env_sets: "env",
  create_env_set: "env",
  update_env_set: "env",
  delete_env_set: "env",
  list_env_set_vars: "env",
  set_env_set_var: "env",
  delete_env_set_var: "env",
  get_prometheus_metrics: "analytics",
  get_project_usage: "servers",
  get_project_usage_recommendations: "servers",
  get_usage: "servers",
  import_score_project: "projects",
  list_project_templates: "projects",
  create_project_from_template: "projects",
  create_status_collection: "analytics",
  list_status_collections: "analytics",
  update_status_collection: "analytics",
  delete_status_collection: "analytics",
  get_instance_flags: "core",
  get_instance_status: "core",
  set_instance_flag: "core",
  list_security_findings: "alerts",
  scan_security_findings: "alerts",
  list_alert_rules: "alerts",
  create_alert_rule: "alerts",
  update_alert_rule: "alerts",
  delete_alert_rule: "alerts",
  list_notification_destinations: "notifications",
  create_notification_destination: "notifications",
  update_notification_destination: "notifications",
  delete_notification_destination: "notifications",
  test_notification_destination: "notifications",
  replay_destination_events: "notifications",
  list_project_notification_destinations: "notifications",
  set_project_notification_destination: "notifications",
  remove_project_notification_destination: "notifications",
  get_smtp_settings: "notifications",
  save_smtp_settings: "notifications",
  scan_project_image: "deployments",
  list_project_image_scans: "deployments",
  get_project_resource_limits: "servers",
  set_project_resource_limits: "servers",
  deploy_project_archive: "deployments",
  list_crash_events: "alerts",
  get_crash_event: "alerts",
};

/**
 * Tools whose result carries a secret that is shown once. Marked in the tool list
 * with `_meta: { "egg/sensitive": true }` so a client can keep the result out of
 * logs and transcripts. Deploy-hook URLs and webhook signing secrets cannot be
 * read again after creation or rotation.
 */
export const SENSITIVE_TOOLS: ReadonlySet<string> = new Set([
  "rotate_deploy_hook",
  "create_notification_channel",
  "create_build_credentials",
]);

export const SCOPE_LEVELS = ["full", "read", "deploy"] as const;
export type ScopeLevel = (typeof SCOPE_LEVELS)[number];

export type McpView = {
  /** Null means every toolset. */
  toolsets: ReadonlySet<Toolset> | null;
  level: ScopeLevel;
};

export const FULL_VIEW: McpView = { toolsets: null, level: "full" };

/**
 * The view a request's query string asks for. Unknown toolset or scope names are
 * a 400, so a typo cannot silently show more or fewer tools than intended.
 */
export function parseMcpView(url: URL): McpView {
  const rawSets = url.searchParams.get("toolsets");
  const rawLevel = url.searchParams.get("scope");

  let toolsets: ReadonlySet<Toolset> | null = null;
  if (rawSets !== null) {
    const names = rawSets.split(",").map((s) => s.trim()).filter((s) => s !== "");
    const chosen = new Set<Toolset>(["core"]);
    for (const name of names) {
      if (!(TOOLSETS as readonly string[]).includes(name)) {
        throw new HttpError(400, `Unknown toolset "${name.slice(0, 40)}". Choose from: ${TOOLSETS.join(", ")}.`, "validation");
      }
      chosen.add(name as Toolset);
    }
    toolsets = chosen;
  }

  let level: ScopeLevel = "full";
  if (rawLevel !== null) {
    if (!(SCOPE_LEVELS as readonly string[]).includes(rawLevel)) {
      throw new HttpError(400, `Unknown scope "${rawLevel.slice(0, 40)}". Use read or deploy.`, "validation");
    }
    level = rawLevel as ScopeLevel;
  }
  return { toolsets, level };
}

/** Whether the connection's view (toolsets and scope level) includes this endpoint. */
export function viewAllows(ep: Endpoint, view: McpView): boolean {
  const set = TOOLSET_OF[ep.id];
  if (set === undefined) return false;
  if (view.toolsets !== null && !view.toolsets.has(set)) return false;

  if (view.level === "read") return ep.readOnly;
  if (view.level === "deploy") return ep.readOnly || ep.scope === "deployments:write";
  return true;
}

/** Whether the endpoint is listed: the token must cover its scope AND the view must include it. */
export function endpointVisible(p: Principal, ep: Endpoint, view: McpView): boolean {
  if (ep.scope !== null && !p.scopes.includes(ep.scope)) return false;
  return viewAllows(ep, view);
}
