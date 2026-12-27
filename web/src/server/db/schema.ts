import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

const ts = (name: string) => integer(name, { mode: "timestamp_ms" });

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  /** Hack Club Auth `sub`. */
  hackClubId: text("hack_club_id").notNull().unique(),
  name: text("name").notNull(),
  email: text("email"),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  /** The address whose mailbox this account proved to Egg itself (an emailed code, or the host operator). */
  emailProven: text("email_proven"),
  slackId: text("slack_id"),
  createdAt: ts("created_at").notNull(),
  /**
   * Set by an administrator's ban. A suspended account keeps working until graceEndsAt, then its writes are
   * refused (see server/account-standing.ts). Reads always work. Changed only through the admin ban actions.
   */
  status: text("status", { enum: ["active", "suspended"] }).notNull().default("active"),
  suspendedAt: ts("suspended_at"),
  graceEndsAt: ts("grace_ends_at"),
  /** The administrator's reason, kept for the audit trail and the admin page. */
  suspensionReason: text("suspension_reason"),
});

/**
 * Personal access tokens for the public API and AI agents. Only a hash is stored;
 * the token is shown once when it is created. `scopes` is a JSON array.
 */
export const apiTokens = sqliteTable(
  "api_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** First characters of the token, shown in lists so tokens can be told apart. */
    prefix: text("prefix").notNull(),
    hash: text("hash").notNull(),
    scopes: text("scopes").notNull(),
    /** JSON array of project ids this token may touch. Empty array means every project of the owner. */
    projectIds: text("project_ids").notNull().default("[]"),
    createdAt: ts("created_at").notNull(),
    lastUsedAt: ts("last_used_at"),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [uniqueIndex("api_tokens_hash_idx").on(t.hash), index("api_tokens_user_idx").on(t.userId)]
);

/**
 * OAuth clients that registered themselves with the authorization server
 * (`server/auth/oauth-server.ts`) over RFC 7591 dynamic registration, so MCP
 * clients can get a token without a person pasting one. Public clients only:
 * no secret is stored, and every code exchange must prove PKCE.
 */
export const publicOAuthClients = sqliteTable("public_oauth_clients", {
  /** Random, shown to the client once and used on every authorize call. */
  id: text("id").primaryKey(),
  /** Name to show on the consent screen. */
  name: text("name").notNull(),
  /** JSON array of the absolute redirect URIs this client may use. */
  redirectUris: text("redirect_uris").notNull(),
  createdAt: ts("created_at").notNull(),
  /** Last time someone approved this client. Clients never approved make room when the table is full. */
  grantedAt: ts("granted_at"),
});

/**
 * One row per authorization request. It is the pending request while its owner
 * looks at the consent screen (`/oauth/consent?request=<id>`), the
 * authorization code after they approve, and spent after the token exchange.
 * The id is 256 random bits: it doubles as the value the browser sees in the
 * consent URL and, once issued, as the code the client exchanges.
 */
export const oauthCodes = sqliteTable(
  "oauth_codes",
  {
    id: text("id").primaryKey(),
    /** The owner whose consent screen this is. Nobody else may answer it. */
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => publicOAuthClients.id, { onDelete: "cascade" }),
    /** JSON array of the scopes the client asked for. */
    scopes: text("scopes").notNull(),
    /** Exact registered URI the answer must go back to. */
    redirectUri: text("redirect_uri").notNull(),
    /** The client's opaque `state`, sent back unchanged with every answer. */
    state: text("state"),
    /** PKCE S256 challenge from the client; the verifier is never stored. */
    codeChallenge: text("code_challenge").notNull(),
    status: text("status", { enum: ["pending", "issued", "used"] }).notNull().default("pending"),
    createdAt: ts("created_at").notNull(),
    /** The same short life for the request and the code that comes out of it. */
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [index("oauth_codes_user_idx").on(t.userId), index("oauth_codes_client_idx").on(t.clientId)]
);

/** Session ids are stored hashed; the raw token only lives in the cookie. */
export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").notNull(),
    /** Null on sessions created before activity tracking; use createdAt for those rows. */
    lastUsedAt: ts("last_used_at"),
    userAgent: text("user_agent"),
    /** When this session last signed in with Hack Club. Sensitive switches need this to be recent. */
    freshAuthAt: ts("fresh_auth_at"),
  },
  (t) => [index("sessions_user_idx").on(t.userId)]
);

/**
 * WebAuthn credentials an account added in settings. Only the public key is stored; the private key never
 * leaves the person's device. A passkey is an extra way into an existing account, never a way to create one.
 */
export const passkeys = sqliteTable(
  "passkeys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Base64url, as the browser reports it. */
    credentialId: text("credential_id").notNull(),
    /** Base64url of the COSE public key. */
    publicKey: text("public_key").notNull(),
    /** The authenticator's signature counter. Synced passkeys always report 0. */
    counter: integer("counter").notNull().default(0),
    /** JSON array of the transports the browser reported, such as `internal` or `usb`. */
    transports: text("transports").notNull().default("[]"),
    backedUp: integer("backed_up", { mode: "boolean" }).notNull().default(false),
    name: text("name").notNull(),
    createdAt: ts("created_at").notNull(),
    lastUsedAt: ts("last_used_at"),
  },
  (t) => [uniqueIndex("passkeys_credential_idx").on(t.credentialId), index("passkeys_user_idx").on(t.userId)]
);

/** One pending WebAuthn challenge. It is deleted the first time it is read, and expires after a few minutes. */
export const passkeyChallenges = sqliteTable(
  "passkey_challenges",
  {
    /** SHA-256 of the handle in the asking browser's cookie. */
    id: text("id").primaryKey(),
    purpose: text("purpose", { enum: ["register", "login", "reauth"] }).notNull(),
    challenge: text("challenge").notNull(),
    /** Null for a sign-in, where the account is not known yet. */
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    /** Hash of the session that asked, so another session cannot spend it. */
    sessionHash: text("session_hash"),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [index("passkey_challenges_expires_idx").on(t.expiresAt), index("passkey_challenges_user_idx").on(t.userId)]
);

export const servers = sqliteTable(
  "servers",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    nestUsername: text("nest_username").notNull(),
    host: text("host").notNull(),
    port: integer("port").notNull().default(22),
    /** OpenSSH public key line the user pastes into the Nest dashboard. */
    publicKey: text("public_key").notNull(),
    /** Sealed OpenSSH private key. */
    privateKeyEnc: text("private_key_enc").notNull(),
    /** SHA256 fingerprint of our own key, shown to the user. */
    keyFingerprint: text("key_fingerprint").notNull(),
    /** Pinned host key of the bastion (trust on first use). */
    hostKeyFingerprint: text("host_key_fingerprint"),
    /**
     * Container permissions. Every switch is off for a new server until you turn it on.
     * A server connected before leftover removal became off by default keeps its stored value.
     */
    allowTerminal: integer("allow_terminal", { mode: "boolean" }).notNull().default(false),
    allowFileWrites: integer("allow_file_writes", { mode: "boolean" }).notNull().default(false),
    allowOrphanRemoval: integer("allow_orphan_removal", { mode: "boolean" }).notNull().default(false),
    /** Memory limit of the build sandbox for this server's projects, in MB. Range in lib/build-memory.ts. */
    buildMemoryMb: integer("build_memory_mb").notNull().default(2048),
    /** CPU limit of the build sandbox in quarter-core units. */
    buildCpuQuarters: integer("build_cpu_quarters").notNull().default(8),
    /**
     * One build at a time on a container. The deployment that holds the lock and the
     * last time it renewed it; a lock that is not renewed for a while is free again.
     */
    buildLockHolder: text("build_lock_holder"),
    buildLockAt: ts("build_lock_at"),
    status: text("status", { enum: ["pending", "connected", "error", "disconnected"] })
      .notNull()
      .default("pending"),
    lastError: text("last_error"),
    /** JSON of the last capability probe. */
    probe: text("probe"),
    lastCheckedAt: ts("last_checked_at"),
    /** Monitor passes in a row that could not connect, and when the first of them ran. */
    monitorFailures: integer("monitor_failures").notNull().default(0),
    unreachableSince: ts("unreachable_since"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("servers_user_nest_idx").on(t.userId, t.nestUsername),
    // One Nest account per instance: a server's whole namespace (systemd units,
    // containers, ~/.egg folder, images) lives in that account's home, so two
    // Egg accounts must never point at the same host login. Only a server that has
    // connected holds the name; an unconfirmed one proves nothing about who owns it.
    uniqueIndex("servers_nest_host_idx").on(t.host, t.nestUsername).where(sql`${t.hostKeyFingerprint} IS NOT NULL`),
  ]
);

export const githubInstallations = sqliteTable("github_installations", {
  /** GitHub's installation id. */
  id: integer("id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  accountLogin: text("account_login").notNull(),
  accountType: text("account_type").notNull(),
  /** The GitHub account that made this link; null on links made before Egg recorded it. */
  githubUserId: integer("github_user_id"),
  githubLogin: text("github_login"),
  ownAccount: integer("own_account", { mode: "boolean" }).notNull().default(false),
  createdAt: ts("created_at").notNull(),
}, (t) => [primaryKey({ columns: [t.id, t.userId] })]);

export const providerConnections = sqliteTable("provider_connections", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider", { enum: ["gitlab", "forgejo", "codeberg", "bitbucket"] }).notNull(),
  label: text("label").notNull(),
  host: text("host").notNull(),
  tokenEnc: text("token_enc").notNull(),
  createdAt: ts("created_at").notNull(),
}, (t) => [index("provider_connections_user_idx").on(t.userId)]);

export const RUNTIMES = ["node", "python", "static", "command", "go", "rust", "ruby", "php", "java"] as const;
export type Runtime = (typeof RUNTIMES)[number];
export const WORKLOAD_KINDS = ["web", "worker"] as const;
/** "image": a prebuilt container image pulled from a registry; nothing is built from source. */
export const DEPLOYMENT_MODES = ["native", "dockerfile", "compose", "image"] as const;

/**
 * How a new release should replace the running one. "rolling" (the default) is to start the new copy
 * before the old one stops; "recreate" to stop first; "blue_green" to bring the new copy up beside the
 * old one and switch once it is healthy. Deploys do not read this yet, so all three behave the same.
 * An app whose containers mount a volume must use "recreate", because two copies must never share a
 * volume at once.
 */
export const DEPLOY_STRATEGIES = ["rolling", "recreate", "blue_green"] as const;
export type DeployStrategy = (typeof DEPLOY_STRATEGIES)[number];
export type PullPolicy = (typeof PULL_POLICIES)[number];

/**
 * Where a project is built. "container": on the user's Nest container, under a memory and CPU
 * cap. "github": in the user's own GitHub Actions workflow, which uploads the finished release;
 * the container then only installs production dependencies and runs it. Egg's own machine
 * builds nothing in either mode.
 */
export const BUILD_LOCATIONS = ["container", "github"] as const;
export type BuildLocation = (typeof BUILD_LOCATIONS)[number];

/**
 * Logins for private container registries, one per owner and registry host. The username and the
 * password are sealed with the instance key (server/crypto); the password is never sent back by the API.
 */
export const registryCredentials = sqliteTable(
  "registry_credentials",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    /** Registry host, with an optional port, such as ghcr.io or registry.example.com:5000. */
    host: text("host").notNull(),
    usernameEnc: text("username_enc").notNull(),
    passwordEnc: text("password_enc").notNull(),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [uniqueIndex("registry_credentials_user_host_idx").on(t.userId, t.host)]
);

export const PULL_POLICIES = ["auto", "always", "cached"] as const;

/**
 * An organization groups projects under shared roles. Personal projects have no
 * organization (`projects.orgId` is null).
 */
export const organizations = sqliteTable(
  "organizations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [uniqueIndex("organizations_slug_idx").on(t.slug)]
);

export const ORG_ROLES = ["owner", "admin", "member", "guest"] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

/** Organization membership. Owners and admins see every project in the organization. */
export const orgMembers = sqliteTable(
  "org_members",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ORG_ROLES }).notNull(),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("org_members_org_user_idx").on(t.orgId, t.userId),
    index("org_members_user_idx").on(t.userId),
  ]
);

/**
 * A budget on one member's projects inside one organization: the most CPU cores and memory
 * (in MB) their projects there may reserve between them, counted from each project's own
 * ceilings. A null field means no budget for that resource, so no row (or null fields) changes
 * nothing. Set by organization owners and admins; removed when the member leaves.
 */
export const orgMemberResourceQuotas = sqliteTable(
  "org_member_resource_quotas",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    cpuCores: real("cpu_cores"),
    memoryLimitMb: integer("memory_limit_mb"),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.userId] })]
);

export const projects = sqliteTable(
  "projects",
  {
    /** Owner opt-in: download cache may retain private packages; it is not a sandbox. */
    buildCacheEnabled: integer("build_cache_enabled", { mode: "boolean" }).notNull().default(false),
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    serverId: text("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    /** Lowercase letters, digits and hyphens. Used in paths and unit names. */
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    /** "owner/name" on GitHub, when imported through the GitHub App. */
    repoFullName: text("repo_full_name"),
    /** Clone URL. For public repos without the App this is all we have. */
    repoUrl: text("repo_url").notNull(),
    sourceProvider: text("source_provider", { enum: ["github", "gitlab", "forgejo", "codeberg", "bitbucket", "generic"] }).notNull().default("github"),
    providerConnectionId: text("provider_connection_id").references(() => providerConnections.id, { onDelete: "restrict" }),
    providerWebhookSecretEnc: text("provider_webhook_secret_enc"),
    installationId: integer("installation_id"),
    productionBranch: text("production_branch").notNull().default("main"),
    rootDir: text("root_dir").notNull().default("."),
    runtime: text("runtime", { enum: RUNTIMES }).notNull(),
    workloadKind: text("workload_kind", { enum: WORKLOAD_KINDS }).notNull().default("web"),
    deploymentMode: text("deployment_mode", { enum: DEPLOYMENT_MODES }).notNull().default("native"),
    deployStrategy: text("deploy_strategy", { enum: DEPLOY_STRATEGIES }).notNull().default("rolling"),
    /** Image mode only: the image reference, such as nginx:1.27 or ghcr.io/owner/app@sha256:... */
    imageRef: text("image_ref"),
    /** Image mode only: when Docker pulls the image. "auto" pulls only if it is missing. */
    pullPolicy: text("pull_policy", { enum: PULL_POLICIES }).notNull().default("auto"),
    /** Image mode only: the registry login for a private image. Null for a public image. */
    registryCredentialId: text("registry_credential_id").references(() => registryCredentials.id, { onDelete: "restrict" }),
    /** Set by the last Compose deploy: the main service mounts a named volume. Such an app must use "recreate". */
    hasVolumes: integer("has_volumes", { mode: "boolean" }).notNull().default(false),
    /** Dockerfile path relative to the repository root; used only in "dockerfile" mode. */
    dockerfilePath: text("dockerfile_path"),
    /** Path of the Compose file relative to the repository root; used only in "compose" mode. */
    composeFilePath: text("compose_file_path"),
    /** The Compose service that is deployed; used only in "compose" mode. */
    composeService: text("compose_service"),
    /**
     * Created from a Score file by import-score. Every deploy then reads score.yaml from the deployed commit and
     * fails when it no longer describes this project (deploy/score-file.ts). Never set for other projects.
     */
    scoreFile: integer("score_file", { mode: "boolean" }).notNull().default(false),
    /** Port the container image listens on; used only in Docker modes. */
    containerPort: integer("container_port"),
    /**
     * Registry reference of a prebuilt image to run as-is; used only in "compose"
     * mode, which then deploys this image directly instead of building from a
     * repository. Null means the Compose file comes from a repository as usual.
     */
    prebuiltImage: text("prebuilt_image"),
    /** Build stage to end the image at; used only in "dockerfile" mode. Null builds the last stage. */
    dockerTargetStage: text("docker_target_stage"),
    /**
     * JSON object of Docker build-time arguments for "dockerfile" mode: each
     * value sealed like an environment variable, keys stored in plain text so
     * the UI can list them. Never returned by an API unsealed.
     */
    buildArgs: text("build_args"),
    /** JSON array of glob path patterns a push must touch before an auto-deploy runs. Empty means every path. */
    /** Whether a deploy may sign in with the project's Git connection to fetch submodules. Off unless the owner turns it on. */
    privateSubmodules: integer("private_submodules", { mode: "boolean" }).notNull().default(false),
    watchPathsInclude: text("watch_paths_include").notNull().default("[]"),
    /** JSON array of glob path patterns that never count towards an auto-deploy, even when an include pattern matched. */
    watchPathsExclude: text("watch_paths_exclude").notNull().default("[]"),
    installCommand: text("install_command"),
    buildCommand: text("build_command"),
    startCommand: text("start_command"),
    /**
     * One shell line run once per production release after the build and before the new release goes live,
     * for example database migrations. A failure or timeout fails the deploy and keeps the current release running.
     * Never run for previews or rollbacks.
     */
    releaseCommand: text("release_command"),
    /** Folder to ship for static sites, relative to the root directory. */
    outputDir: text("output_dir"),
    /** Where builds run: on the container, or in GitHub Actions. */
    buildLocation: text("build_location", { enum: BUILD_LOCATIONS }).notNull().default("container"),
    /** Port the app listens on. Map your domain to this port in Nest. */
    port: integer("port").notNull(),
    listenPort: integer("listen_port"),
    /** Full Egg host-to-container listener list; null keeps the legacy single-port view. */
    servicePorts: text("service_ports"),
    /** Optional private service name recorded by Egg; DNS is managed outside Egg. */
    internalDomain: text("internal_domain"),
    healthPath: text("health_path").notNull().default("/"),
    /** How long one request to the health path may take, during a deploy and while the app runs. */
    healthTimeoutSeconds: integer("health_timeout_seconds").notNull().default(3),
    /** Seconds between checks of the running app. Null follows the server's own schedule (MONITOR_INTERVAL_MS). */
    healthIntervalSeconds: integer("health_interval_seconds"),
    /** Seconds between tries while a new release starts. */
    healthDeployIntervalSeconds: integer("health_deploy_interval_seconds").notNull().default(1),
    /** How long a new release may take to answer before the deploy fails and the old one is put back. */
    healthDeployWaitSeconds: integer("health_deploy_wait_seconds").notNull().default(45),
    /** When the last check on the project's own interval began. Unused without `healthIntervalSeconds`. */
    healthCheckedAt: ts("health_checked_at"),
    /** Set while someone has stopped the app on purpose. Monitoring leaves it alone and pushes do not deploy it. */
    stoppedAt: ts("stopped_at"),
    autoDeploy: integer("auto_deploy", { mode: "boolean" })
      .notNull()
      .default(true),
    /** SHA-256 of the deploy hook token. The token itself is shown once and never stored. */
    hookHash: text("hook_hash"),
    hookCreatedAt: ts("hook_created_at"),
    /** Sealed Discord or Slack webhook URL that gets a message when a deployment finishes. */
    notifyUrlEnc: text("notify_url_enc"),
    notifyOn: text("notify_on", { enum: ["all", "failures"] })
      .notNull()
      .default("all"),
    /** Result of the last uptime check. Alerts fire when this changes, not on every check. */
    monitorState: text("monitor_state", { enum: ["unknown", "up", "down"] })
      .notNull()
      .default("unknown"),
    monitorSince: ts("monitor_since"),
    /** Failed checks in a row. One blip is not an outage. */
    monitorFailures: integer("monitor_failures").notNull().default(0),
    /** Warn when the server's disk, memory or CPU load share reaches this percent. */
    alertDiskPct: integer("alert_disk_pct").notNull().default(90),
    alertMemPct: integer("alert_mem_pct").notNull().default(90),
    alertCpuPct: integer("alert_cpu_pct").notNull().default(90),
    /** Failed checks in a row before the app counts as down. */
    alertFailures: integer("alert_failures").notNull().default(2),
    /** A check slower than this many milliseconds counts as failed. Null means no limit. */
    alertSlowMs: integer("alert_slow_ms"),
    /** Which events go to the webhook. Deploy results also follow `notifyOn`. */
    alertOnDown: integer("alert_on_down", { mode: "boolean" }).notNull().default(true),
    alertOnRecovery: integer("alert_on_recovery", { mode: "boolean" }).notNull().default(true),
    alertOnResource: integer("alert_on_resource", { mode: "boolean" }).notNull().default(true),
    alertOnDeploy: integer("alert_on_deploy", { mode: "boolean" }).notNull().default(true),
    /** Alerts are recorded but not sent until this time. */
    alertMutedUntil: ts("alert_muted_until"),
    /** Muted until someone resumes alerts. */
    alertMutedForever: integer("alert_muted_forever", { mode: "boolean" })
      .notNull()
      .default(false),
    /** Public key for the analytics snippet. Null means analytics is off. */
    analyticsKey: text("analytics_key"),
    /** Unguessable id in the public status page URL. Null means there is no public page. */
    statusKey: text("status_key"),
    /**
     * Owner opt-in: list this project's latest deployments on the public Egg homepage. Separate from the
     * status page. Only ever honoured for a repository that GitHub confirms is public (server/public-feed.ts).
     */
    homepageFeed: integer("homepage_feed", { mode: "boolean" }).notNull().default(false),
    /** While on, the app cannot be deleted (or moved to the trash) until someone switches it off. */
    deletionProtected: integer("deletion_protected", { mode: "boolean" }).notNull().default(false),
    /** systemd's result for the service's last exit, such as "oom-kill". Null when unknown. */
    lastExitResult: text("last_exit_result"),
    /** Organization that owns this project. Null for a personal project. */
    orgId: text("org_id").references(() => organizations.id, { onDelete: "set null" }),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("projects_user_slug_idx").on(t.userId, t.slug),
    // Unit, container, folder, image and Compose-project names are slug-only on the
    // server, so the slug must be unique per server across all users of that server.
    uniqueIndex("projects_server_slug_idx").on(t.serverId, t.slug),
    uniqueIndex("projects_server_listen_port_idx").on(t.serverId, t.listenPort).where(sql`${t.listenPort} is not null`),
    uniqueIndex("projects_server_internal_domain_idx").on(t.serverId, t.internalDomain).where(sql`${t.internalDomain} is not null`),
    uniqueIndex("projects_hook_idx").on(t.hookHash),
    uniqueIndex("projects_analytics_idx").on(t.analyticsKey),
    uniqueIndex("projects_status_idx").on(t.statusKey),
    index("projects_user_idx").on(t.userId),
    index("projects_org_idx").on(t.orgId),
  ]
);

export const PROJECT_ROLES = ["admin", "member", "viewer"] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

/** Old per-project roles. They grant no access; the rows are kept, not read for permissions. */
export const projectMembers = sqliteTable(
  "project_members",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: PROJECT_ROLES }).notNull(),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("project_members_project_user_idx").on(t.projectId, t.userId),
    index("project_members_user_idx").on(t.userId),
  ]
);

/**
 * Email invitations to an organization. Only the SHA-256 of the token is stored;
 * the link is shown once. `acceptedAt`, `cancelledAt` and `expiresAt` make a
 * token single-use and time-limited.
 */
export const invitations = sqliteTable(
  "invitations",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role", { enum: ORG_ROLES }).notNull(),
    tokenHash: text("token_hash").notNull(),
    invitedBy: text("invited_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: ts("expires_at").notNull(),
    acceptedAt: ts("accepted_at"),
    acceptedBy: text("accepted_by").references(() => users.id, { onDelete: "set null" }),
    cancelledAt: ts("cancelled_at"),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("invitations_token_hash_idx").on(t.tokenHash),
    index("invitations_org_idx").on(t.orgId),
  ]
);

/**
 * Transfer of a project to another user. The recipient must already be a project
 * member and must accept. Pending requests expire after 7 days.
 */
export const ownershipTransfers = sqliteTable(
  "ownership_transfers",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    fromUserId: text("from_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    toUserId: text("to_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    state: text("state", { enum: ["pending", "accepted", "declined", "cancelled", "expired"] })
      .notNull()
      .default("pending"),
    expiresAt: ts("expires_at").notNull(),
    resolvedAt: ts("resolved_at"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [index("ownership_transfers_project_idx").on(t.projectId, t.state), index("ownership_transfers_to_idx").on(t.toUserId, t.state)]
);

export const providerWebhookDeliveries = sqliteTable("provider_webhook_deliveries", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  deliveryId: text("delivery_id").notNull(),
  receivedAt: ts("received_at").notNull(),
}, (t) => [uniqueIndex("provider_webhook_delivery_project_id_idx").on(t.projectId, t.deliveryId)]);

export const envVars = sqliteTable(
  "env_vars",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    valueEnc: text("value_enc").notNull(),
    target: text("target", { enum: ["all", "production", "preview"] })
      .notNull()
      .default("all"),
    secret: integer("secret", { mode: "boolean" }).notNull().default(true),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [uniqueIndex("env_project_key_idx").on(t.projectId, t.key, t.target)]
);

/** Account-wide sets of variables shared by the owner's projects. */
export const sharedEnvSets = sqliteTable(
  "shared_env_sets",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("shared_env_sets_user_name_idx").on(t.userId, t.name),
    uniqueIndex("shared_env_sets_default_user_idx").on(t.userId).where(sql`${t.isDefault} = 1`),
  ]
);

/** Encrypted values stored in one shared environment set. */
export const sharedEnvVars = sqliteTable(
  "shared_env_vars",
  {
    id: text("id").primaryKey(),
    setId: text("set_id")
      .notNull()
      .references(() => sharedEnvSets.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    valueEnc: text("value_enc").notNull(),
    target: text("target", { enum: ["all", "production", "preview"] })
      .notNull()
      .default("all"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [uniqueIndex("shared_env_vars_set_key_idx").on(t.setId, t.key, t.target)]
);

/**
 * SSH keys Egg generates for you, beyond the per-server key stored on the
 * servers row. Each key's private half is sealed for its own row, and is
 * replaced by a seal of "removed" once the key is revoked.
 */
export const SSH_KEY_KINDS = ["github_deploy", "git_key", "personal"] as const;
export type SshKeyKind = (typeof SSH_KEY_KINDS)[number];

export const sshKeys = sqliteTable(
  "ssh_keys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The project a github_deploy or git_key belongs to. Always null for personal keys. */
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    /** "github_deploy": added to the linked repo through the GitHub App. "git_key": pasted by you on your own git host. "personal": for your own use outside Egg. */
    kind: text("kind", { enum: SSH_KEY_KINDS }).notNull(),
    name: text("name").notNull(),
    publicKey: text("public_key").notNull(),
    privateKeyEnc: text("private_key_enc").notNull(),
    /** SHA256 fingerprint of the public key, shown in lists. */
    fingerprint: text("fingerprint").notNull(),
    /** The id GitHub gave the deploy key, so it can be removed there on revoke. */
    externalId: text("external_id"),
    createdAt: ts("created_at").notNull(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    // One active key per project and kind; revoking frees the slot.
    uniqueIndex("ssh_keys_project_kind_idx")
      .on(t.projectId, t.kind)
      .where(sql`${t.projectId} is not null and ${t.revokedAt} is null`),
    index("ssh_keys_user_idx").on(t.userId),
  ]
);

export const DEPLOY_STATES = [
  "queued",
  "building",
  "deploying",
  "ready",
  "error",
  "canceled",
] as const;
export type DeployState = (typeof DEPLOY_STATES)[number];

export const deployments = sqliteTable(
  "deployments",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    triggeredBy: text("triggered_by"),
    env: text("env", { enum: ["production", "preview"] }).notNull(),
    state: text("state", { enum: DEPLOY_STATES }).notNull().default("queued"),
    source: text("source", {
      enum: ["manual", "webhook", "hook", "redeploy", "rollback", "archive"],
    }).notNull(),
    branch: text("branch").notNull(),
    commitSha: text("commit_sha"),
    commitMessage: text("commit_message"),
    /** Pull request this preview was built for, when it came from one. */
    prNumber: integer("pr_number"),
    author: text("author"),
    /** Port this release listens on. Previews get their own. */
    port: integer("port").notNull(),
    listenPort: integer("listen_port"),
    /** Directory name under the project's releases folder on the server. */
    releaseId: text("release_id").notNull(),
    /** The main Compose service the release was built with. Empty: not Compose. Null: built before this was recorded. */
    composeService: text("compose_service"),
    /** JSON of the containerPort and servicePorts the release was run with. Null: built before this was recorded. */
    releasePorts: text("release_ports"),
    /** True for the release currently serving the production port. */
    isCurrent: integer("is_current", { mode: "boolean" })
      .notNull()
      .default(false),
    /** True once its release folder and service were removed from the server. */
    cleanedUp: integer("cleaned_up", { mode: "boolean" })
      .notNull()
      .default(false),
    /** Size of the uploaded archive, for the log and the UI. */
    archiveBytes: integer("archive_bytes"),
    error: text("error"),
    createdAt: ts("created_at").notNull(),
    startedAt: ts("started_at"),
    /** Set atomically immediately before production/preview activation; cancellation is refused after this point. */
    activationStartedAt: ts("activation_started_at"),
    /** Set just before what serves the app is replaced. Without it an interrupted deployment changed nothing that runs. */
    switchStartedAt: ts("switch_started_at"),
    finishedAt: ts("finished_at"),
    /** Before/after comparison 15 minutes after the deploy became ready. JSON; null until it has run. */
    postDeployCheck: text("post_deploy_check"),
    postDeployCheckedAt: ts("post_deploy_checked_at"),
  },
  (t) => [
    index("deployments_project_idx").on(t.projectId, t.createdAt, t.id),
    index("deployments_state_idx").on(t.state),
    // One app in one state. Without it SQLite answers from the state index and reads every app's ready releases.
    index("deployments_project_state_idx").on(t.projectId, t.state, t.createdAt),
    // Closes the check-then-act race in the webhook dedupe: a retried or racing
    // push for the same commit cannot start a second active build.
    uniqueIndex("deployments_active_webhook_commit_idx")
      .on(t.projectId, t.branch, t.commitSha)
      .where(
        sql`${t.source} = 'webhook' and ${t.commitSha} is not null and ${t.state} in ('queued', 'building', 'deploying')`
      ),
    // Closes the same race for deploy hooks: one active hook deployment per project.
    uniqueIndex("deployments_active_hook_idx")
      .on(t.projectId)
      .where(
        sql`${t.source} = 'hook' and ${t.state} in ('queued', 'building', 'deploying')`
      ),
  ]
);

/** Short-lived, operation-scoped credentials for an external GitHub Actions build. */
export const buildCredentials = sqliteTable(
  "build_credentials",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    scope: text("scope", { enum: ["upload_preview", "upload_production", "env_preview", "env_production"] }).notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: ts("created_at").notNull(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    uniqueIndex("build_credentials_project_scope_idx").on(t.projectId, t.scope),
    index("build_credentials_expiry_idx").on(t.expiresAt),
  ]
);

/**
 * Secrets only a Dockerfile build can read: passed to `docker build` as BuildKit `--secret`, so they
 * never become build args, image layers or runtime environment. Only production deploys receive them;
 * a preview build, which may come from an untrusted pull request, gets none. Values are sealed and
 * never returned; the API lists names only. At most 20 per project.
 */
export const projectBuildSecrets = sqliteTable(
  "project_build_secrets",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** The secret's id in the Dockerfile (`RUN --mount=type=secret,id=NAME`). */
    name: text("name").notNull(),
    valueEnc: text("value_enc").notNull(),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [uniqueIndex("project_build_secrets_project_name_idx").on(t.projectId, t.name)]
);

export const deploymentLogs = sqliteTable(
  "deployment_logs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    deploymentId: text("deployment_id")
      .notNull()
      .references(() => deployments.id, { onDelete: "cascade" }),
    at: ts("at").notNull(),
    level: text("level", { enum: ["info", "warn", "error"] })
      .notNull()
      .default("info"),
    message: text("message").notNull(),
  },
  (t) => [index("logs_deployment_idx").on(t.deploymentId, t.id), index("logs_retention_at_idx").on(t.at)]
);

export const crashReports = sqliteTable(
  "crash_reports",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    releaseId: text("release_id").notNull(),
    createdAt: ts("created_at").notNull(),
    reason: text("reason").notNull(),
    capturedLines: text("captured_lines").notNull(),
  },
  (t) => [index("crash_reports_project_created_idx").on(t.projectId, t.createdAt, t.id)]
);

export const domains = sqliteTable(
  "domains",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    serverId: text("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    domain: text("domain").notNull(),
    port: integer("port").notNull(),
    status: text("status", { enum: ["pending", "valid", "invalid"] })
      .notNull()
      .default("pending"),
    /** When ownership was first proven. A verified claim never expires, whatever its status now. */
    verifiedAt: ts("verified_at"),
    lastCheckedAt: ts("last_checked_at"),
    createdAt: ts("created_at").notNull(),
    /** The last owner action on this domain (added, re-pointed, re-verified). The reclaim
     *  window for an abandoned pending claim runs from this, not from the add date. */
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [uniqueIndex("domains_domain_idx").on(t.domain)]
);

export const JOB_TYPES = ["deploy", "rollback"] as const;

/** A simple durable queue. The worker claims rows with an UPDATE. */
export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    type: text("type", { enum: JOB_TYPES }).notNull(),
    /** Deployment the job acts on. */
    deploymentId: text("deployment_id")
      .notNull()
      .references(() => deployments.id, { onDelete: "cascade" }),
    /**
     * The deployment's project, copied here so the database itself can refuse a second
     * running job for one project (`jobs_running_project_idx`). Set when the job is queued
     * and again when it is claimed; null on rows from before migration 0042.
     */
    projectId: text("project_id"),
    state: text("state", {
      enum: ["queued", "running", "done", "failed"],
    })
      .notNull()
      .default("queued"),
    attempts: integer("attempts").notNull().default(0),
    lockedBy: text("locked_by"),
    lockedAt: ts("locked_at"),
    error: text("error"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    index("jobs_state_idx").on(t.state, t.createdAt),
    // Deleting a deployment cascades here. The index below it is partial, so SQLite read every job per deployment.
    index("jobs_deployment_idx").on(t.deploymentId),
    // One live job per deployment, so a double enqueue cannot run it twice.
    uniqueIndex("jobs_active_deployment_idx")
      .on(t.deploymentId)
      .where(sql`${t.state} in ('queued', 'running')`),
    // One running job per project, enforced by the database. The claim query already checks
    // this; the index catches anything that gets past it (a second process, a bug).
    uniqueIndex("jobs_running_project_idx")
      .on(t.projectId)
      .where(sql`${t.state} = 'running' and ${t.projectId} is not null`),
  ]
);

/** Durable, explicitly requested cleanup. Remote failure keeps these rows for retry. */
export const cleanupJobs = sqliteTable(
  "cleanup_jobs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    scope: text("scope", { enum: ["account", "project"] }).notNull(),
    /** Snapshot id only; the project row is deleted only after remote cleanup succeeds. */
    projectId: text("project_id"),
    state: text("state", { enum: ["draining", "running", "failed", "done"] }).notNull().default("draining"),
    requestedAt: ts("requested_at").notNull(),
    notBefore: ts("not_before").notNull(),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    attempts: integer("attempts").notNull().default(0),
    step: text("step").notNull().default("draining"),
    leaseOwner: text("lease_owner"),
    leaseUntil: ts("lease_until"),
    error: text("error"),
    warnings: text("warnings"),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    index("cleanup_jobs_queue_idx").on(t.state, t.notBefore),
    uniqueIndex("cleanup_jobs_active_account_idx")
      .on(t.userId)
      .where(sql`${t.scope} = 'account' and ${t.state} in ('draining', 'running', 'failed')`),
    uniqueIndex("cleanup_jobs_active_project_idx")
      .on(t.userId, t.projectId)
      .where(sql`${t.scope} = 'project' and ${t.state} in ('draining', 'running', 'failed')`),
  ]
);

/** Per-project progress retained until the whole account cleanup is complete. */
export const cleanupItems = sqliteTable(
  "cleanup_items",
  {
    id: text("id").primaryKey(),
    cleanupJobId: text("cleanup_job_id")
      .notNull()
      .references(() => cleanupJobs.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull(),
    serverId: text("server_id").notNull(),
    projectName: text("project_name").notNull(),
    projectSlug: text("project_slug").notNull(),
    serverLabel: text("server_label").notNull(),
    state: text("state", { enum: ["pending", "running", "failed", "done"] }).notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    step: text("step").notNull().default("pending"),
    error: text("error"),
    warnings: text("warnings"),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    index("cleanup_items_job_idx").on(t.cleanupJobId, t.state),
    uniqueIndex("cleanup_items_job_project_idx").on(t.cleanupJobId, t.projectId),
  ]
);

/** Active SSH sessions opened by Egg. Cleanup waits for them to close. */
export const cleanupOperations = sqliteTable(
  "cleanup_operations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    serverId: text("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
    openedAt: ts("opened_at").notNull(),
  },
  (t) => [index("cleanup_operations_server_idx").on(t.serverId, t.openedAt)]
);

/** Display and interface choices, one row per user. Values are validated in code, not in SQL. */
export const userPreferences = sqliteTable("user_preferences", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  /**
   * Legacy: "light" | "dark" | "system" from before themes were light or dark only. A row that still
   * says light or dark has not been converted; the next save writes "system" and the columns below.
   */
  theme: text("theme").notNull().default("system"),
  /** The fixed theme used when matching the device is off (a theme id; older rows hold an accent name). */
  accent: text("accent").notNull().default("default"),
  /** Use `lightPreset` when the device is light and `darkPreset` when it is dark. */
  matchDevice: integer("match_device", { mode: "boolean" }).notNull().default(true),
  /** The light theme used while matching the device. */
  lightPreset: text("light_preset").notNull().default("egg-light"),
  /** The dark theme used while matching the device. */
  darkPreset: text("dark_preset").notNull().default("egg-dark"),
  /** "comfortable" | "compact". */
  density: text("density").notNull().default("comfortable"),
  /** "system" | "reduce" | "no-preference". */
  reducedMotion: text("reduced_motion").notNull().default("system"),
  defaultBranch: text("default_branch"),
  displayName: text("display_name"),
  avatar: text("avatar").notNull().default("pixel-01"),
  /** JSON object of the analytics features a new project starts with. `{}` means every one is off. */
  analyticsDefaults: text("analytics_defaults").notNull().default("{}"),
  /** JSON object of per-chapter marks, see src/lib/onboarding-marks.ts */
  onboarding: text("onboarding").notNull().default("{}"),
  /** Show the display name on public status pages and the homepage feed. Off shows "Someone". */
  showNamePublic: integer("show_name_public", { mode: "boolean" }).notNull().default(true),
  updatedAt: ts("updated_at").notNull(),
});

export type UserPreferences = typeof userPreferences.$inferSelect;
export type NewUserPreferences = typeof userPreferences.$inferInsert;

/**
 * A person's own colour themes. Private to the owner: every read and write is
 * by (id, user_id). `tokens` is a JSON object of hex colours for the names in
 * THEME_TOKENS (src/lib/custom-theme.ts), checked on the way in and again on
 * the way out. At most 20 per account (CUSTOM_THEME_LIMIT).
 */
export const userThemes = sqliteTable(
  "user_themes",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** "light" | "dark". */
    scheme: text("scheme").notNull(),
    tokens: text("tokens").notNull(),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [index("user_themes_user_idx").on(t.userId)]
);

export type UserTheme = typeof userThemes.$inferSelect;

/**
 * Who did what. `level` says which scope the entry belongs to: an app event, an
 * organization event (then `orgId` is set) or an instance-wide admin event. Kept
 * for 180 days (see cleanup-audit.ts).
 */
export const auditLog = sqliteTable("audit_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id"),
  action: text("action").notNull(),
  target: text("target"),
  meta: text("meta"),
  level: text("level", { enum: ["app", "organization", "instance"] }).notNull().default("app"),
  orgId: text("org_id"),
  at: ts("at").notNull(),
}, (t) => [
  index("audit_log_action_at_idx").on(t.action, t.at),
  // Retention pruning deletes by timestamp alone.
  index("audit_log_at_idx").on(t.at),
  index("audit_log_org_idx").on(t.orgId, t.at),
  // A person's own activity: the feed, its total and the account export.
  index("audit_log_user_at_idx").on(t.userId, t.at),
]);

/** Server load, memory and disk, sampled by the worker so the dashboard can show trends. */
export const usageSamples = sqliteTable(
  "usage_samples",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    serverId: text("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    at: ts("at").notNull(),
    cpuLoad: real("cpu_load"),
    cpus: integer("cpus"),
    memUsedMb: integer("mem_used_mb"),
    memTotalMb: integer("mem_total_mb"),
    diskUsedMb: integer("disk_used_mb"),
    diskTotalMb: integer("disk_total_mb"),
  },
  (t) => [index("usage_server_at_idx").on(t.serverId, t.at)]
);

/**
 * One row per page view reported by the analytics snippet. There is no IP, no
 * cookie and no user agent here. `visitor` is a hash that changes every day,
 * so it can count a day's visitors but cannot follow anyone across days.
 */
export const pageviews = sqliteTable(
  "pageviews",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    at: ts("at").notNull(),
    path: text("path").notNull(),
    /** The referring site's host, only when the project records referrers. */
    referrer: text("referrer"),
    visitor: text("visitor").notNull(),
    /** The campaign values from the address, only when the project records referrers. At most 80 characters each. */
    utmSource: text("utm_source"),
    utmMedium: text("utm_medium"),
    utmCampaign: text("utm_campaign"),
    /** Salted HMAC of the random id in the visitor's browser, only when the project records retention. */
    vid: text("vid"),
    /** Two-letter country code (ISO 3166-1 alpha-2), only when the project records visitor countries. Never an IP address, city or region. */
    country: text("country"),
  },
  (t) => [index("pageviews_project_at_idx").on(t.projectId, t.at)]
);

/**
 * Which extra things a project's analytics script may record. Every switch is
 * off until the owner turns it on, and a project with no row here has them all
 * off. `funnelSteps` is a JSON array of { kind: "page" | "track", value }.
 */
export const analyticsSettings = sqliteTable("analytics_settings", {
  projectId: text("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  clicks: integer("clicks", { mode: "boolean" }).notNull().default(false),
  time: integer("time", { mode: "boolean" }).notNull().default(false),
  funnel: integer("funnel", { mode: "boolean" }).notNull().default(false),
  funnelSteps: text("funnel_steps"),
  /** Referring site and campaign values on page views. */
  referrers: integer("referrers", { mode: "boolean" }).notNull().default(false),
  /** Raw UTM values are never collected unless this additional opt-in is enabled. */
  campaigns: integer("campaigns", { mode: "boolean" }).notNull().default(false),
  /** JSON allowlists keyed by source/medium/campaign; only exact listed labels are transmitted. */
  utmAllowlist: text("utm_allowlist").notNull().default("{}"),
  /** Per-project analytics retention. 90 preserves the legacy behavior. */
  retentionDays: integer("retention_days").notNull().default(90),
  /** Web vitals and script errors. */
  vitals: integer("vitals", { mode: "boolean" }).notNull().default(false),
  /** Custom events (data-egg-track with an optional data-egg-value). */
  events: integer("events", { mode: "boolean" }).notNull().default(false),
  /** The "on the site now" view. */
  live: integer("live", { mode: "boolean" }).notNull().default(false),
  /** A random id in the visitor's browser, to tell new visitors from returning ones. */
  retention: integer("retention", { mode: "boolean" }).notNull().default(false),
  /** The visitor's country (two letters, from a bundled offline database) on page views. Off by default. */
  locations: integer("locations", { mode: "boolean" }).notNull().default(false),
  updatedAt: ts("updated_at").notNull(),
});

/**
 * Opt-in analytics events other than page views. `kind` is "click" (`label` is
 * a short element label), "time" (`bucket` is a time-on-page bucket) or
 * "goal" (`label` is a funnel step name). Click and time rows carry no visitor
 * id and no timestamp, only the UTC `day` and the project. A goal row also
 * carries the same daily salted `visitor` hash as a page view and the time
 * (`at`), because a funnel has to count a visitor once and in order.
 */
export const analyticsEvents = sqliteTable(
  "analytics_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    kind: text("kind").notNull(),
    label: text("label"),
    bucket: text("bucket"),
    visitor: text("visitor"),
    at: ts("at"),
    /** For kind "track": the optional data-egg-value (at most 40 plain characters). */
    value: text("value"),
  },
  (t) => [index("analytics_events_project_day_idx").on(t.projectId, t.day, t.kind)]
);

/**
 * One speed summary per page view, sent when the page is hidden. Each metric is
 * rounded and null when the browser did not report it. Milliseconds, except
 * `cls`, which is a unitless score. No visitor id.
 */
export const analyticsVitals = sqliteTable(
  "analytics_vitals",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    at: ts("at").notNull(),
    path: text("path").notNull(),
    lcp: integer("lcp"),
    cls: real("cls"),
    inp: integer("inp"),
    fcp: integer("fcp"),
    ttfb: integer("ttfb"),
  },
  (t) => [index("analytics_vitals_project_at_idx").on(t.projectId, t.at)]
);

/**
 * A JavaScript error reported by the page: the message (at most 200
 * characters), the script's file name without its address, and the line.
 * No stack, no address, no visitor id.
 */
export const analyticsErrors = sqliteTable(
  "analytics_errors",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    at: ts("at").notNull(),
    message: text("message").notNull(),
    file: text("file"),
    line: integer("line"),
  },
  (t) => [index("analytics_errors_project_at_idx").on(t.projectId, t.at)]
);

/**
 * Triage state of an error group. Groups are computed from `analytics_errors`
 * by fingerprint (see server/error-fingerprint.ts); this row only holds what a
 * person decided. No message or query string is stored here. A group with no
 * row is open and unassigned.
 */
export const analyticsErrorGroups = sqliteTable(
  "analytics_error_groups",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    fingerprint: text("fingerprint").notNull(),
    status: text("status", { enum: ["open", "resolved", "ignored"] }).notNull().default("open"),
    /** The project member this group is assigned to, or null. */
    assigneeId: text("assignee_id"),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [uniqueIndex("analytics_error_groups_project_fp_idx").on(t.projectId, t.fingerprint)]
);

/**
 * Heartbeats for the live view: one row a minute from each open, visible page,
 * with the salted retention code. Deleted after an hour.
 */
export const analyticsLive = sqliteTable(
  "analytics_live",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    at: ts("at").notNull(),
    vid: text("vid").notNull(),
  },
  (t) => [index("analytics_live_project_at_idx").on(t.projectId, t.at)]
);

/** Memory, CPU and restarts of one project's service, sampled by the worker. */
export const projectSamples = sqliteTable(
  "project_samples",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** The production deployment whose generated current release link was stable during this probe. */
    deploymentId: text("deployment_id").references(() => deployments.id, { onDelete: "set null" }),
    at: ts("at").notNull(),
    memMb: real("mem_mb"),
    /** Share of one CPU core used since the previous sample, in percent. */
    cpuPercent: real("cpu_percent"),
    /** Total CPU time the service has used, in nanoseconds. Used to work out cpuPercent. */
    cpuNs: real("cpu_ns"),
    restarts: integer("restarts"),
    /**
     * Exit status and systemd's reason (exit-code, signal, oom-kill, ...) of the
     * service's last main process, kept when it was not a clean exit. Only the
     * status and the reason are kept, never the program's output.
     */
    exitCode: integer("exit_code"),
    exitReason: text("exit_reason"),
    /** Time the health path took, in milliseconds. Null when nothing answered or it was not checked. */
    healthMs: integer("health_ms"),
    /** Whether the health path answered below a server error. Null when the service was not checked. */
    healthOk: integer("health_ok", { mode: "boolean" }),
  },
  (t) => [
    index("project_samples_idx").on(t.projectId, t.at),
    index("project_samples_deployment_at_idx").on(t.deploymentId, t.at),
  ]
);

export const ALERT_RULE_METRICS = ["cpu_percent", "memory_mb", "latency_ms"] as const;
export const ALERT_METRICS = ["cpu", "memory", "disk", "response_ms"] as const;
export const ALERT_RULE_STORAGE_METRICS = [...ALERT_RULE_METRICS, ...ALERT_METRICS] as const;
export type AlertRuleMetric = (typeof ALERT_RULE_STORAGE_METRICS)[number];
export type AlertMetric = (typeof ALERT_METRICS)[number];
export const ALERT_RULE_STATUSES = ["ok", "over", "firing", "recovering", "no_data"] as const;
export type AlertRuleStatus = (typeof ALERT_RULE_STATUSES)[number];

/**
 * A threshold rule on one app metric. `status` is the last evaluated state; the
 * time fields say when the metric first crossed the line and when it came back.
 */
export const alertRules = sqliteTable(
  "alert_rules",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** Present on the newer named-rule API; legacy rules use an empty name. */
    name: text("name").notNull().default(""),
    metric: text("metric", { enum: ALERT_RULE_STORAGE_METRICS }).notNull(),
    comparison: text("comparison", { enum: ["above", "below"] }).notNull(),
    threshold: real("threshold").notNull(),
    /** Minutes the metric must stay past the threshold before the rule fires. */
    durationMinutes: integer("duration_minutes").notNull(),
    paused: integer("paused", { mode: "boolean" }).notNull().default(false),
    status: text("status", { enum: ALERT_RULE_STATUSES }).notNull().default("ok"),
    breachSince: ts("breach_since"),
    recoverSince: ts("recover_since"),
    lastValue: real("last_value"),
    evaluatedAt: ts("evaluated_at"),
    /** Newer rule runner's hold and recovery windows, in seconds. */
    holdSeconds: integer("hold_seconds").notNull().default(0),
    resolveSeconds: integer("resolve_seconds").notNull().default(0),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    breachStartedAt: ts("breach_started_at"),
    recoveredAt: ts("recovered_at"),
    firedAt: ts("fired_at"),
    mutedFire: integer("muted_fire", { mode: "boolean" }).notNull().default(false),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [index("alert_rules_project_idx").on(t.projectId)]
);

/**
 * A deleted app, kept for 30 days. `payload` is a snapshot of its rows (sealed
 * fields stay sealed); restoring puts them back under the same ids.
 */
export const projectTrash = sqliteTable(
  "project_trash",
  {
    projectId: text("project_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    serverId: text("server_id").notNull(),
    payload: text("payload").notNull(),
    deletedAt: ts("deleted_at").notNull(),
    purgeAt: ts("purge_at").notNull(),
  },
  (t) => [index("project_trash_user_idx").on(t.userId), index("project_trash_purge_idx").on(t.purgeAt)]
);

export const ALERT_TYPES = ["down", "disk", "memory", "cpu", "deploy", "job", "rule"] as const;
export type AlertType = (typeof ALERT_TYPES)[number];

/**
 * Alerts that fired, kept for 90 days. A row stays open (no `resolvedAt`)
 * while the problem lasts, so one crossing fires once. Deploy results are
 * single events and never resolve.
 */
export const alertEvents = sqliteTable(
  "alert_events",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    type: text("type", { enum: ALERT_TYPES }).notNull(),
    message: text("message").notNull(),
    firedAt: ts("fired_at").notNull(),
    resolvedAt: ts("resolved_at"),
    /** True when alerts were muted as it fired, so nothing was sent. */
    muted: integer("muted", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [index("alert_events_project_idx").on(t.projectId, t.firedAt)]
);

/**
 * Metrics a custom alert rule can watch. cpu, memory and disk are the same
 * whole-container shares the built-in resource alerts use; response_ms is how
 * long the health path took to answer. Egg has no per-project request
 * counter, so there is no request-rate metric.
 */
/**
 * A metric threshold the owner sets beyond the built-in per-project limits:
 * the metric must stay over the threshold for `holdSeconds` of consecutive
 * checks before the rule fires, and back under it for `resolveSeconds` before
 * the rule resolves. The three timestamps are the rule's evaluation state, so
 * a monitor pass that cannot run leaves the breach window intact.
 */
// --- notification destinations (destinations-anchor) ---

export const DESTINATION_KINDS = ["discord", "slack", "webhook", "email"] as const;
export type DestinationKind = (typeof DESTINATION_KINDS)[number];

/** Groups of events a project can route to a destination. */
export const NOTIFICATION_EVENTS = ["alerts", "deployments"] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

/**
 * One place notifications can go, defined once per account instead of per
 * project: a Discord or Slack incoming webhook, or a generic https receiver.
 * The target URL is sealed; `host` keeps only the display part.
 */
export const notificationDestinations = sqliteTable(
  "notification_destinations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind", { enum: DESTINATION_KINDS }).notNull(),
    /** Sealed JSON `{ url }`, opened only to deliver. */
    targetEnc: text("target_enc").notNull(),
    /** Host name of the target URL, shown in lists. */
    host: text("host").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [index("notification_destinations_user_idx").on(t.userId)]
);

/** One project's decision to send a group of events to one destination. */
export const projectNotificationRoutes = sqliteTable(
  "project_notification_routes",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    destinationId: text("destination_id")
      .notNull()
      .references(() => notificationDestinations.id, { onDelete: "cascade" }),
    /** JSON array of NOTIFICATION_EVENTS this project sends to the destination. */
    events: text("events").notNull(),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("project_notification_routes_idx").on(t.projectId, t.destinationId),
    index("project_notification_routes_destination_idx").on(t.destinationId),
  ]
);

/**
 * One delivery of one event to one destination, the same ledger shape as
 * `webhook_deliveries` but for destinations: short error codes only, no
 * response bodies, kept for 30 days. The signed webhook ledger itself is
 * untouched by this.
 */
export const notificationDeliveries = sqliteTable(
  "notification_deliveries",
  {
    id: text("id").primaryKey(),
    destinationId: text("destination_id")
      .notNull()
      .references(() => notificationDestinations.id, { onDelete: "cascade" }),
    /** Null for a test message, which has no project behind it. */
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    event: text("event").notNull(),
    status: text("status", { enum: ["pending", "success", "failed"] })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    /** Short code only (for example http_500, dns_failed, blocked_address), never a response body. */
    lastErrorCode: text("last_error_code"),
    createdAt: ts("created_at").notNull(),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    index("notification_deliveries_destination_idx").on(t.destinationId, t.createdAt),
    index("notification_deliveries_project_idx").on(t.projectId, t.createdAt),
  ]
);

/**
 * A person's choice to get one event kind by email at their own verified address, for the projects they
 * own. No row means off, which is how every account starts, so nothing changes until someone opts in.
 * Sign-in, invitation and security mail never read this table and cannot be switched off.
 */
export const userEventEmails = sqliteTable(
  "user_event_emails",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    event: text("event", { enum: NOTIFICATION_EVENTS }).notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.event] })]
);

// --- outbound webhooks (webhooks-anchor) ---

export const WEBHOOK_EVENTS = [
  "deployment.started",
  "deployment.succeeded",
  "deployment.failed",
  "deploy.regressed",
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/**
 * An address the owner wants told about deployments. The secret is sealed
 * (never stored in the clear) and shown once. `projectId` null means every
 * project the owner has; `events` is a JSON array of WEBHOOK_EVENTS.
 */
export const webhooks = sqliteTable(
  "webhooks",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    secretEnc: text("secret_enc").notNull(),
    events: text("events").notNull(),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
    secretRotatedAt: ts("secret_rotated_at"),
  },
  (t) => [index("webhooks_user_idx").on(t.userId)]
);

/** One delivery of one event to one webhook, kept for 30 days. */
export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    webhookId: text("webhook_id")
      .notNull()
      .references(() => webhooks.id, { onDelete: "cascade" }),
    event: text("event").notNull(),
    deploymentId: text("deployment_id"),
    status: text("status", { enum: ["pending", "success", "failed"] })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    /** Short code only (for example http_500, timeout, blocked_address), never a response body. */
    lastErrorCode: text("last_error_code"),
    createdAt: ts("created_at").notNull(),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    index("webhook_deliveries_webhook_idx").on(t.webhookId, t.createdAt),
    index("webhook_deliveries_created_idx").on(t.createdAt),
  ]
);

/** Hashes of authenticated inbound GitHub payloads, retained to reject replays across restarts. */
export const githubWebhookEvents = sqliteTable("github_webhook_events", {
  /** Legacy SQL column name; now stores the digest of event type plus signed body. */
  eventHash: text("body_hash").primaryKey(),
  receivedAt: ts("received_at").notNull(),
});

/**
 * Every pull_request webhook event for a project, recorded from the day this
 * shipped (GitHub is not backfilled). `action` is the GitHub action as sent;
 * the activity heatmap counts "opened". Kept apart from deployments so a PR
 * that never builds still shows up.
 */
export const pullRequestEvents = sqliteTable("pull_request_events", {
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  action: text("action").notNull(),
  number: integer("number").notNull(),
  createdAt: ts("created_at").notNull(),
}, (t) => [index("pull_request_events_project_idx").on(t.projectId, t.createdAt)]);

/**
 * Per-project switches for the statistics section. Every switch defaults to off;
 * a project with no row has everything off. Visitors is the same data as the
 * analytics pages, shown on the statistics section only when this is on.
 */
export const projectStatistics = sqliteTable("project_statistics", {
  projectId: text("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  deployCount: integer("deploy_count", { mode: "boolean" }).notNull().default(false),
  deploySuccess: integer("deploy_success", { mode: "boolean" }).notNull().default(false),
  buildTime: integer("build_time", { mode: "boolean" }).notNull().default(false),
  visitors: integer("visitors", { mode: "boolean" }).notNull().default(false),
  updatedAt: ts("updated_at").notNull(),
});

/** Local-mode credential hash; the recovery secret remains in the owner's private environment. */
export const localAuthCredentials = sqliteTable("local_auth_credentials", {
  id: text("id").primaryKey(),
  /** Null for the local-mode owner row; set for a person who turned on password sign-in. A row is the switch: no row, no password. */
  userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
  passwordHash: text("password_hash").notNull(),
  /** Scrypt hash of the recovery key; the key itself is shown once and never stored. */
  recoveryKeyHash: text("recovery_key_hash"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
}, (t) => [uniqueIndex("local_auth_credentials_user_idx").on(t.userId)]);

/** Private vulnerability reports; report text, identity and evidence are sealed together. */
export const securityReports = sqliteTable("security_reports", {
  id: text("id").primaryKey(),
  payloadEnc: text("payload_enc").notNull(),
  storedBytes: integer("stored_bytes").notNull(),
  status: text("status", { enum: ["new", "reviewing", "resolved"] }).notNull().default("new"),
  createdAt: ts("created_at").notNull(),
}, (t) => [index("security_reports_created_idx").on(t.createdAt)]);

/** Instance-wide operational settings. Only the explicitly configured administrator may change them. */
export const instanceSettings = sqliteTable("instance_settings", {
  id: text("id").primaryKey(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
  message: text("message").notNull().default(""),
  startsAt: ts("starts_at"),
  endsAt: ts("ends_at"),
  updatedAt: ts("updated_at").notNull(),
  updatedBy: text("updated_by").notNull(),
});

/**
 * Accounts that administer the instance, granted by an existing administrator. The account named in
 * SECURITY_REPORT_ADMIN_ID is always an administrator and cannot be removed here.
 */
export const instanceAdmins = sqliteTable("instance_admins", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  grantedBy: text("granted_by").references(() => users.id, { onDelete: "set null" }),
  grantedAt: ts("granted_at").notNull(),
});

/**
 * One reachability check of Nest or of Egg itself, once a minute. Public figures
 * only: no user, project or visitor is stored. `latencyMs` is null when nothing
 * answered. Kept for 90 days.
 */
export const statusProbes = sqliteTable(
  "status_probes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    target: text("target", { enum: ["nest-site", "nest-app", "egg"] }).notNull(),
    checkedAt: ts("checked_at").notNull(),
    ok: integer("ok", { mode: "boolean" }).notNull(),
    httpStatus: integer("http_status"),
    latencyMs: integer("latency_ms"),
  },
  (t) => [index("status_probes_target_at_idx").on(t.target, t.checkedAt)]
);

/**
 * A command that runs on a schedule inside the project's current release, as a
 * systemd timer on the container. Its run history uses systemd's real
 * InvocationID values and is synchronized from invocation-tagged journal
 * records; unsynchronized records remain subject to the container's journal
 * retention policy.
 */
export const scheduledJobs = sqliteTable(
  "scheduled_jobs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Five-field cron expression, normalised and interpreted in timeZone. */
    schedule: text("schedule").notNull(),
    /** First step for legacy clients; ordered steps are stored as JSON in steps. */
    command: text("command").notNull(),
    steps: text("steps").notNull().default("[]"),
    timeZone: text("time_zone").notNull().default("UTC"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [index("scheduled_jobs_project_idx").on(t.projectId)]
);

/** One actual systemd activation of a scheduled job, including timer starts. */
export const scheduledJobRuns = sqliteTable(
  "scheduled_job_runs",
  {
    /** Stable database key derived from the job id and systemd InvocationID. */
    id: text("id").primaryKey(),
    jobId: text("job_id")
      .notNull()
      .references(() => scheduledJobs.id, { onDelete: "cascade" }),
    invocationId: text("invocation_id").notNull(),
    /** Null when the start marker was rotated before history could be synchronized. */
    startedAt: ts("started_at"),
    /** Null while running or when systemd did not provide a terminal marker. */
    endedAt: ts("ended_at"),
    state: text("state", { enum: ["running", "cancelling", "succeeded", "failed", "cancelled", "unknown"] }).notNull(),
    exitCode: integer("exit_code"),
    exitStatus: text("exit_status"),
    /** Set only after systemd confirms that this exact active invocation was stopped. */
    cancelRequestedAt: ts("cancel_requested_at"),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("scheduled_job_runs_invocation_idx").on(t.jobId, t.invocationId),
    index("scheduled_job_runs_job_started_idx").on(t.jobId, t.startedAt),
  ]
);

/** Completed backend deployment stages. Metadata contains only allowlisted measurements. */
export const deployStageMetrics = sqliteTable("deploy_stage_metrics", {
  id: text("id").primaryKey(),
  deploymentId: text("deployment_id").notNull().references(() => deployments.id, { onDelete: "cascade" }),
  stage: text("stage").notNull(),
  startedAt: ts("started_at").notNull(),
  finishedAt: ts("finished_at").notNull(),
  durationMs: integer("duration_ms").notNull(),
  bytes: integer("bytes"),
  metadata: text("metadata"),
}, (t) => [index("deploy_stage_metrics_deployment_idx").on(t.deploymentId)]);

/** Shared coordination for periodic, idempotent control-plane maintenance. */
export const maintenanceLeases = sqliteTable("maintenance_leases", {
  name: text("name").primaryKey(), owner: text("owner").notNull(),
  expiresAt: ts("expires_at").notNull(), updatedAt: ts("updated_at").notNull(),
});

/** Local and optional remote outcomes for each database backup attempt. */
export const backupRuns = sqliteTable(
  "backup_runs",
  {
    id: text("id").primaryKey(),
    startedAt: ts("started_at").notNull(),
    finishedAt: ts("finished_at"),
    ok: integer("ok", { mode: "boolean" }).notNull().default(false),
    remoteOk: integer("remote_ok", { mode: "boolean" }).notNull().default(true),
    file: text("file"),
    bytes: integer("bytes").notNull().default(0),
    error: text("error"),
  },
  (t) => [index("backup_runs_started_idx").on(t.startedAt)]
);

/** Expiring encrypted import plans; only the server owner may confirm a cutover. */
export const adoptionPlans = sqliteTable("adoption_plans", {
  id: text("id").primaryKey(), userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  payloadEnc: text("payload_enc").notNull(), state: text("state").notNull().default("planned"),
  createdAt: ts("created_at").notNull(), expiresAt: ts("expires_at").notNull(),
  confirmedAt: ts("confirmed_at"), error: text("error"),
});

// --- OAuth 2.1 / PKCE (oauth-anchor) ---

/**
 * A registered OAuth client. `client_id` is the public identifier (prefixed
 * `eggcli_`) and is safe to store in the clear; `client_secret_hash` is a
 * SHA-256 hash, so the secret is shown only once at registration.
 * `redirect_uris` and `scopes` are JSON arrays.
 */
export const oauthClients = sqliteTable(
  "oauth_clients",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    clientId: text("client_id").notNull().unique(),
    clientSecretHash: text("client_secret_hash").notNull(),
    /** JSON array of exact redirect URIs, matched literally at token time. */
    redirectUris: text("redirect_uris").notNull(),
    /** JSON array of scope strings this client may request. */
    scopes: text("scopes").notNull(),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [index("oauth_clients_user_idx").on(t.userId)]
);

/**
 * A short-lived, single-use authorization code (10 minutes). Only the SHA-256
 * hash of the code is stored; `code_challenge` is the PKCE S256 challenge.
 */
export const oauthGrants = sqliteTable(
  "oauth_grants",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull().unique(),
    scopes: text("scopes").notNull(),
    /** Set only by a consent that covered organization budgets; older `mcp:exec` approvals stay without it. */
    orgManage: integer("org_manage", { mode: "boolean" }).notNull().default(false),
    codeChallenge: text("code_challenge").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
  },
  (t) => [index("oauth_grants_user_idx").on(t.userId)]
);

/**
 * An issued access token (1 day). Only its SHA-256 hash is stored and looked
 * up; the raw token (prefixed `egg_oauth_`) is shown only once.
 */
export const oauthTokens = sqliteTable(
  "oauth_tokens",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    scopes: text("scopes").notNull(),
    /** Set only by a consent that covered organization budgets; older `mcp:exec` approvals stay without it. */
    orgManage: integer("org_manage", { mode: "boolean" }).notNull().default(false),
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").notNull(),
    /** The refresh-token family this access token belongs to, so revoking the family revokes it too. */
    familyId: text("family_id"),
  },
  (t) => [index("oauth_tokens_user_idx").on(t.userId), index("oauth_tokens_family_idx").on(t.familyId)]
);

/**
 * A refresh token (30 days from the first grant of its family). Only the hash
 * is stored. Every use rotates it: the presented row gets `used_at` and a new
 * row joins the same family. Presenting a row that is already used means the
 * token leaked, so the whole family and its access tokens are revoked.
 */
export const oauthRefreshTokens = sqliteTable(
  "oauth_refresh_tokens",
  {
    id: text("id").primaryKey(),
    familyId: text("family_id").notNull(),
    clientId: text("client_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    scopes: text("scopes").notNull(),
    /** Set only by a consent that covered organization budgets; older `mcp:exec` approvals stay without it. */
    orgManage: integer("org_manage", { mode: "boolean" }).notNull().default(false),
    /** Absolute: rotation carries this forward, so a family cannot be kept alive forever. */
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [index("oauth_refresh_tokens_family_idx").on(t.familyId), index("oauth_refresh_tokens_user_idx").on(t.userId)]
);

/**
 * One Idempotency-Key answer, per (token, key). A row is a claim while `state` is
 * pending, then holds the first answer for replay. A sensitive answer is stored
 * with an empty body, so a repeat is refused and no secret is kept. A row expires
 * 24 hours after it was claimed. `claimId` lets only the request that made the
 * claim finish or release it.
 */
export const idempotencyKeys = sqliteTable(
  "idempotency_keys",
  {
    /** The token id that made the first request, so one token never replays another's answer. */
    scope: text("scope").notNull(),
    key: text("key").notNull(),
    claimId: text("claim_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    state: text("state", { enum: ["pending", "done"] }).notNull(),
    status: integer("status"),
    body: text("body").notNull().default(""),
    headers: text("headers").notNull().default("[]"),
    sensitive: integer("sensitive", { mode: "boolean" }).notNull().default(false),
    createdAt: ts("created_at").notNull(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.key] }), index("idempotency_keys_expires_idx").on(t.expiresAt)]
);

/** Installed first-party grafts are selected from the static Egg registry. */
export const graftInstallations = sqliteTable("graft_installations", {
  graftId: text("graft_id").primaryKey(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
  changedBy: text("changed_by").references(() => users.id, { onDelete: "set null" }),
  changedAt: ts("changed_at").notNull(),
  createdAt: ts("created_at").notNull(),
});

export const graftAnnouncements = sqliteTable(
  "graft_announcements",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    status: text("status", { enum: ["draft", "published"] }).notNull().default("draft"),
    pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
    publishedAt: ts("published_at"),
    expiresAt: ts("expires_at"),
    createdBy: text("created_by").notNull().references(() => users.id, { onDelete: "cascade" }),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [index("graft_announcements_feed_idx").on(t.status, t.pinned, t.publishedAt)]
);

export const graftAnnouncementDismissals = sqliteTable(
  "graft_announcement_dismissals",
  {
    announcementId: text("announcement_id")
      .notNull()
      .references(() => graftAnnouncements.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    dismissedAt: ts("dismissed_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.announcementId, t.userId] }),
    index("graft_announcement_dismissals_user_idx").on(t.userId),
  ]
);

export const GRAFT_FORUM_CATEGORIES = ["bug", "feature", "question", "discussion"] as const;
export const GRAFT_FORUM_STATUSES = ["open", "planned", "in_progress", "complete", "declined"] as const;
export const GRAFT_FORUM_PRIORITIES = ["normal", "high", "low"] as const;

export const graftForumThreads = sqliteTable(
  "graft_forum_threads",
  {
    id: text("id").primaryKey(),
    category: text("category", { enum: GRAFT_FORUM_CATEGORIES }).notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    status: text("status", { enum: GRAFT_FORUM_STATUSES }).notNull().default("open"),
    priority: text("priority", { enum: GRAFT_FORUM_PRIORITIES }).notNull().default("normal"),
    pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
    locked: integer("locked", { mode: "boolean" }).notNull().default(false),
    authorId: text("author_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [index("graft_forum_threads_feed_idx").on(t.pinned, t.updatedAt)]
);

export const graftForumReplies = sqliteTable(
  "graft_forum_replies",
  {
    id: text("id").primaryKey(),
    threadId: text("thread_id")
      .notNull()
      .references(() => graftForumThreads.id, { onDelete: "cascade" }),
    authorId: text("author_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [index("graft_forum_replies_thread_idx").on(t.threadId, t.createdAt)]
);

export const graftForumVotes = sqliteTable(
  "graft_forum_votes",
  {
    threadId: text("thread_id")
      .notNull()
      .references(() => graftForumThreads.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.threadId, t.userId] }),
    index("graft_forum_votes_user_idx").on(t.userId),
  ]
);

export const GRAFT_GREENHOUSE_STATUSES = ["draft", "active", "review", "complete"] as const;

export const graftGreenhouseWorkspaces = sqliteTable(
  "graft_greenhouse_workspaces",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    goal: text("goal").notNull(),
    branch: text("branch"),
    status: text("status", { enum: GRAFT_GREENHOUSE_STATUSES }).notNull().default("draft"),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [index("graft_greenhouse_user_idx").on(t.userId, t.updatedAt), index("graft_greenhouse_project_idx").on(t.projectId)]
);

export const graftGreenhouseNotes = sqliteTable(
  "graft_greenhouse_notes",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => graftGreenhouseWorkspaces.id, { onDelete: "cascade" }),
    authorId: text("author_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [index("graft_greenhouse_notes_workspace_idx").on(t.workspaceId, t.createdAt)]
);
/**
 * Docker registry credentials for pulling prebuilt images (the Compose image
 * sources of a project). One credential per registry host per project. The
 * secret is sealed for its own row exactly like project variables and is never
 * returned; only the registry host, username and timestamps are visible.
 */
export const projectRegistryCredentials = sqliteTable(
  "project_registry_credentials",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** The registry host, lowercased, with optional port: ghcr.io, registry.example.com:5000, docker.io. */
    registry: text("registry").notNull(),
    username: text("username").notNull(),
    secretEnc: text("secret_enc").notNull(),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [uniqueIndex("project_registry_credentials_project_registry_idx").on(t.projectId, t.registry)]
);

export type ProjectRegistryCredentialRow = typeof projectRegistryCredentials.$inferSelect;

/** Unused. Organization-wide registry logins were removed (a member who owned a project could read the
 * password from their own server); the table stays because migration 0102 is already applied. */
export const orgRegistryCredentials = sqliteTable(
  "org_registry_credentials",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The registry host, lowercased, with optional port, as for project logins. */
    registry: text("registry").notNull(),
    username: text("username").notNull(),
    secretEnc: text("secret_enc").notNull(),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [uniqueIndex("org_registry_credentials_org_registry_idx").on(t.orgId, t.registry)]
);

export const CONFIG_FINDING_KINDS = ["plaintext_secret", "public_exposure", "cache_privacy", "mutable_image_tag"] as const;
export type ConfigFindingKind = (typeof CONFIG_FINDING_KINDS)[number];
export const CONFIG_FINDING_SEVERITIES = ["high", "medium", "low"] as const;
export type ConfigFindingSeverity = (typeof CONFIG_FINDING_SEVERITIES)[number];
export const CONFIG_FINDING_STATUSES = ["open", "resolved"] as const;

/**
 * One configuration-security finding for a project, recomputed from the
 * project's stored settings by config-security.ts. A scan diffs its findings
 * against these rows: one that disappears is marked resolved and one that
 * returns reopens, so `status` reflects what the owner saw and did. `detail`
 * describes the finding in plain language and never contains the value that
 * triggered it.
 */
export const configSecurityFindings = sqliteTable(
  "config_security_findings",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: CONFIG_FINDING_KINDS }).notNull(),
    /** Stable key for one finding within the project and kind, e.g. "startCommand:0"; scans diff on it. */
    fingerprint: text("fingerprint").notNull(),
    severity: text("severity", { enum: CONFIG_FINDING_SEVERITIES }).notNull(),
    detail: text("detail").notNull(),
    status: text("status", { enum: CONFIG_FINDING_STATUSES }).notNull().default("open"),
    firstSeenAt: ts("first_seen_at").notNull(),
    lastSeenAt: ts("last_seen_at").notNull(),
    resolvedAt: ts("resolved_at"),
  },
  (t) => [
    uniqueIndex("config_findings_project_kind_fp_idx").on(t.projectId, t.kind, t.fingerprint),
    index("config_findings_project_idx").on(t.projectId),
  ]
);

export const CRASH_KINDS = ["oom_kill", "exit_code", "signal", "start_limit", "unknown"] as const;
export type CrashKind = (typeof CRASH_KINDS)[number];

/**
 * A crash of a project's service, one row per distinct crash shape ("group").
 * Captured when a status probe or a journal read finds the service failed: the
 * bounded final journal output of the most recent occurrence, what systemd said
 * about the failed activation (OOM kill, exit code, signal, start limit), the
 * restart counter and the live release at the time. A recurring crash increments
 * `count` instead of adding rows; the group key is a digest of the kind and the
 * normalized final error line, so the same failure keeps landing on one row.
 */
export const crashEvents = sqliteTable(
  "crash_events",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** Digest of the crash kind and its normalized final error line; stable across recurrences. */
    groupKey: text("group_key").notNull(),
    kind: text("kind", { enum: CRASH_KINDS }).notNull(),
    /** systemd's Result for the failed activation, for example "oom-kill" or "start-limit-hit". Null when only the journal said. */
    result: text("result"),
    /** Exit status of the main process, when it exited. */
    exitCode: integer("exit_code"),
    /** Signal number that killed the main process, when it was killed. */
    exitSignal: integer("exit_signal"),
    /** The normalized final error line the group key was made from. */
    signature: text("signature").notNull(),
    /** Bounded final journal output of the most recent occurrence, oldest line first, joined with newlines. */
    output: text("output").notNull().default(""),
    outputTruncated: integer("output_truncated", { mode: "boolean" }).notNull().default(false),
    /** systemd's restart counter when this occurrence was captured. */
    restarts: integer("restarts"),
    /** The release UUID that was live when this occurrence was captured, when known. */
    releaseId: text("release_id"),
    /** How many times this crash shape has been seen. */
    count: integer("count").notNull().default(1),
    firstSeenAt: ts("first_seen_at").notNull(),
    lastSeenAt: ts("last_seen_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("crash_events_project_group_idx").on(t.projectId, t.groupKey),
    index("crash_events_project_last_seen_idx").on(t.projectId, t.lastSeenAt),
  ]
);

export type CrashEventRow = typeof crashEvents.$inferSelect;

/**
 * Per-project CPU and memory ceilings applied when the project's service runs,
 * on both native (systemd) and container (Compose) deployments. Null fields
 * mean no ceiling for that resource.
 */
export const projectResourceLimits = sqliteTable("project_resource_limits", {
  projectId: text("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  /** CPU cores the service may use at most; fractional values allowed. Null means no limit. */
  cpuCores: real("cpu_cores"),
  /** Memory the service may use at most, in megabytes. Null means no limit. */
  memoryLimitMb: integer("memory_limit_mb"),
  updatedAt: ts("updated_at").notNull(),
});

/**
 * One image-scan report from the operator-provided scanner (Trivy when
 * installed) for a project's deployed image. Only the severity summary is
 * served by the API; the raw report is stored bounded for debugging.
 */
export const imageScanFindings = sqliteTable(
  "image_scan_findings",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** Registry reference of the image that was scanned. */
    imageRef: text("image_ref").notNull(),
    deploymentId: text("deployment_id").references(() => deployments.id, { onDelete: "set null" }),
    criticalCount: integer("critical_count").notNull().default(0),
    highCount: integer("high_count").notNull().default(0),
    mediumCount: integer("medium_count").notNull().default(0),
    lowCount: integer("low_count").notNull().default(0),
    unknownCount: integer("unknown_count").notNull().default(0),
    /** Bounded scanner JSON report. Never served unfiltered. */
    reportJson: text("report_json"),
    scanner: text("scanner").notNull().default("trivy"),
    scannedAt: ts("scanned_at").notNull(),
  },
  (t) => [
    index("image_scan_findings_project_idx").on(t.projectId, t.scannedAt),
    // Deleting a deployment clears this link; without the index that read every stored report.
    index("image_scan_findings_deployment_idx").on(t.deploymentId),
  ]
);

/** A named group of projects shown together on one public status page. */
export const statusPageCollections = sqliteTable(
  "status_page_collections",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Unguessable id in the public collection URL, like a project's statusKey. Null until the owner publishes the page. */
    statusKey: text("status_key"),
    name: text("name").notNull(),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("status_page_collections_key_idx").on(t.statusKey).where(sql`${t.statusKey} is not null`),
    index("status_page_collections_user_idx").on(t.userId),
  ]
);

/** One project's membership in a status page collection, with display order. */
export const statusPageCollectionMembers = sqliteTable(
  "status_page_collection_members",
  {
    collectionId: text("collection_id")
      .notNull()
      .references(() => statusPageCollections.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
  },
  (t) => [
    uniqueIndex("status_page_collection_members_idx").on(t.collectionId, t.projectId),
    index("status_page_collection_members_project_idx").on(t.projectId),
  ]
);

/** Instance-wide SMTP credentials used by "email" notification destinations. Single row with id "default". */
export const smtpSettings = sqliteTable("smtp_settings", {
  id: text("id").primaryKey(),
  host: text("host").notNull(),
  port: integer("port").notNull().default(587),
  username: text("username"),
  /** Sealed SMTP password, like environment variable values. */
  passwordEnc: text("password_enc"),
  fromAddress: text("from_address").notNull(),
  secure: integer("secure", { mode: "boolean" }).notNull().default(true),
  updatedAt: ts("updated_at").notNull(),
});

/** Instance-wide flags set by administrators, for example gating new signups or new server connections. */
export const instanceFlags = sqliteTable("instance_flags", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: ts("updated_at").notNull(),
  updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
});

/**
 * One-time codes for sign-in by email. Only a keyed digest of each code is stored, bound to its address.
 * A new code retires the older ones for the same address; a code is spent when used, or burned after too
 * many wrong guesses (`used_at` is set in each case).
 */
export const emailLoginCodes = sqliteTable(
  "email_login_codes",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    codeHash: text("code_hash").notNull(),
    expiresAt: ts("expires_at").notNull(),
    attempts: integer("attempts").notNull().default(0),
    createdAt: ts("created_at").notNull(),
    usedAt: ts("used_at"),
  },
  (t) => [index("email_login_codes_email_idx").on(t.email, t.createdAt)]
);

/**
 * The pending code that proves a signed-in account controls its email address. One per account: a new
 * code replaces the old one. Only a keyed digest is stored, bound to the account and the address.
 */
export const emailVerificationCodes = sqliteTable("email_verification_codes", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  codeHash: text("code_hash").notNull(),
  expiresAt: ts("expires_at").notNull(),
  attempts: integer("attempts").notNull().default(0),
});

/** One-time links that let an operator sign an existing account in without its identity provider. */
export const loginLinks = sqliteTable(
  "login_links",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** SHA-256 of the token shown once when the link is created. */
    tokenHash: text("token_hash").notNull(),
    /** A users.id for an administrator, or host-cli for an operator using the host command. */
    createdBy: text("created_by").notNull(),
    createdAt: ts("created_at").notNull(),
    expiresAt: ts("expires_at").notNull().default(sql`(strftime('%s','now') * 1000 + 900000)`),
    usedAt: ts("used_at"),
  },
  (t) => [
    uniqueIndex("login_links_token_hash_unique").on(t.tokenHash),
    index("login_links_user_created_idx").on(t.userId, t.createdAt),
  ]
);

/** Fixed-window counters for authentication and administration limits shared across app processes. */
export const rateLimitHits = sqliteTable(
  "rate_limit_hits",
  {
    bucket: text("bucket").notNull(),
    keyHash: text("key_hash").notNull(),
    windowStart: integer("window_start").notNull(),
    count: integer("count").notNull(),
  },
  (t) => [primaryKey({ columns: [t.bucket, t.keyHash, t.windowStart] })]
);

/** One-time links that let an administrator admit a single account in invite-only signup mode. */
export const signupInvites = sqliteTable(
  "signup_invites",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    /** SHA-256 of the link token; the raw token is only returned when the invite is created. */
    tokenHash: text("token_hash").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: ts("created_at").notNull(),
    expiresAt: ts("expires_at").notNull().default(sql`(strftime('%s','now') * 1000 + 604800000)`),
    usedAt: ts("used_at"),
    usedBy: text("used_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    uniqueIndex("signup_invites_token_hash_unique").on(t.tokenHash),
    index("signup_invites_email_created_idx").on(t.email, t.createdAt),
  ]
);

export const DATABASE_ENGINES = ["postgres", "redis"] as const;
export type DatabaseEngine = (typeof DATABASE_ENGINES)[number];
export const DATABASE_STATES = ["creating", "running", "stopped", "failed"] as const;

/**
 * A one-click database: one Postgres or Redis container that Egg runs as its own small Compose stack
 * on a server that can run Docker Compose. Its data lives in a named Docker volume that Egg never
 * removes without an explicit confirmation. The password is sealed like an environment variable and
 * never returned. `projectId` is the app that receives the connection variable `envName` at deploy time.
 */
export const databases = sqliteTable(
  "databases",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    serverId: text("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
    /** The app that gets the connection variable. Null when no app is linked. */
    projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
    /** Lowercase letters, digits and hyphens. Used in the container, volume and folder names. */
    name: text("name").notNull(),
    engine: text("engine", { enum: DATABASE_ENGINES }).notNull(),
    /** The image's major version, such as "17" for postgres:17-alpine. */
    version: text("version").notNull(),
    passwordEnc: text("password_enc").notNull(),
    /** Published on 127.0.0.1 only, for apps that run directly on the server. */
    hostPort: integer("host_port").notNull(),
    /** The variable the linked app receives, such as DATABASE_URL. */
    envName: text("env_name").notNull(),
    /** Hour of the day (UTC) of the daily dump. Null means scheduled dumps are off. */
    backupHour: integer("backup_hour"),
    /** How many dumps are kept on the server. */
    backupKeep: integer("backup_keep").notNull().default(7),
    /** Copy each verified dump to the S3 storage the BACKUP_S3_* settings name. Off until the owner turns it on. */
    offsiteBackups: integer("offsite_backups", { mode: "boolean" }).notNull().default(false),
    state: text("state", { enum: DATABASE_STATES }).notNull().default("creating"),
    lastError: text("last_error"),
    /** Set while the owner has stopped the database on purpose. Only Start runs it again. */
    stoppedAt: ts("stopped_at"),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("databases_server_name_idx").on(t.serverId, t.name),
    uniqueIndex("databases_server_port_idx").on(t.serverId, t.hostPort),
    index("databases_project_idx").on(t.projectId),
    index("databases_user_idx").on(t.userId),
  ]
);

export type DatabaseRow = typeof databases.$inferSelect;

/**
 * Deleted databases whose S3 copies are still to be removed. A trigger on `databases` (migration 0110)
 * adds the row, so cascades are covered; it goes once the database's folder in the bucket is empty.
 */
export const databaseOffsitePurges = sqliteTable("database_offsite_purges", {
  databaseId: text("database_id").primaryKey(),
  /** Off-server copies were on when the database was deleted. */
  hadOffsite: integer("had_offsite", { mode: "boolean" }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  createdAt: ts("created_at").notNull(),
});
