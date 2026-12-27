/** Version of the downloaded account-data document. Increase when its shape changes incompatibly. */
export const ACCOUNT_EXPORT_SCHEMA_VERSION = 1;

/** Schema tables with `user_id` columns whose safe account data is represented in the download. */
export const ACCOUNT_EXPORT_USER_ID_TABLES = {
  apiTokens: "api_tokens",
  sessions: "sessions",
  passkeys: "passkeys",
  servers: "servers",
  githubInstallations: "github_installations",
  providerConnections: "provider_connections",
  registryCredentials: "registry_credentials",
  databases: "databases",
  orgMembers: "org_members",
  projects: "projects",
  projectMembers: "project_members",
  sharedEnvSets: "shared_env_sets",
  sshKeys: "ssh_keys",
  domains: "domains",
  userPreferences: "user_preferences",
  userThemes: "user_themes",
  auditLog: "audit_log",
  projectTrash: "project_trash",
  notificationDestinations: "notification_destinations",
  webhooks: "webhooks",
  instanceAdmins: "instance_admins",
  adoptionPlans: "adoption_plans",
  oauthClients: "oauth_clients",
  oauthTokens: "oauth_tokens",
  oauthRefreshTokens: "oauth_refresh_tokens",
  graftAnnouncementDismissals: "graft_announcement_dismissals",
  graftForumVotes: "graft_forum_votes",
  graftGreenhouseWorkspaces: "graft_greenhouse_workspaces",
  statusPageCollections: "status_page_collections",
} as const;

/** Excludes credentials and transient state; the export test checks every omitted user-owned table. */
export const ACCOUNT_EXPORT_EXCLUDED_USER_ID_TABLES = {
  oauthCodes: { table: "oauth_codes", reason: "Short-lived OAuth consent and authorization codes contain PKCE or bearer material." },
  cleanupJobs: { table: "cleanup_jobs", reason: "Operational deletion progress is transient and may contain remote cleanup details." },
  cleanupOperations: { table: "cleanup_operations", reason: "Active SSH cleanup-operation state is operational, not account content." },
  localAuthCredentials: { table: "local_auth_credentials", reason: "Password and recovery-key hashes are authentication secrets." },
  oauthGrants: { table: "oauth_grants", reason: "Single-use OAuth authorization-code hashes and PKCE challenges are credential material." },
  emailVerificationCodes: { table: "email_verification_codes", reason: "A pending verification code digest is credential material and expires within minutes." },
  loginLinks: { table: "login_links", reason: "Single-use sign-in-link hashes are credentials and expire independently." },
  passkeyChallenges: { table: "passkey_challenges", reason: "Single-use WebAuthn challenges expire within minutes and are not account content." },
  orgMemberResourceQuotas: { table: "org_member_resource_quotas", reason: "A budget is set by the organization's owners and admins, not written by the member. The member reads their own through the API." },
  userEventEmails: { table: "user_event_emails", reason: "Per-kind choices to receive event emails at the account's own address. The owner reads and changes them through the notification email settings endpoints, and they are deleted with the account." },
} as const;

export type AccountExportInput = {
  profile: { id: string; name: string; email: string | null; hackClubId: string; createdAt: Date };
  servers: readonly unknown[];
  githubInstallations: readonly unknown[];
  providerConnections: readonly unknown[];
  registryCredentials: readonly unknown[];
  databases: readonly unknown[];
  sshKeys: readonly unknown[];
  projects: readonly unknown[];
  projectMemberships: readonly unknown[];
  environmentVariables: readonly unknown[];
  sharedEnvironmentSets: readonly unknown[];
  deployments: readonly unknown[];
  domains: readonly unknown[];
  notificationDestinations: readonly unknown[];
  notificationRoutes: readonly unknown[];
  webhooks: readonly unknown[];
  apiTokens: readonly unknown[];
  oauthClients: readonly unknown[];
  oauthTokens: readonly unknown[];
  oauthRefreshTokens: readonly unknown[];
  sessions: readonly unknown[];
  passkeys: readonly unknown[];
  auditEntries: readonly unknown[];
  organizationMemberships: readonly unknown[];
  organizationInvitations: readonly unknown[];
  preferences: unknown | null;
  themes: readonly unknown[];
  deletedProjects: readonly unknown[];
  instanceAdmin: unknown | null;
  adoptionPlans: readonly unknown[];
  announcementDismissals: readonly unknown[];
  forumVotes: readonly unknown[];
  greenhouseWorkspaces: readonly unknown[];
  statusPageCollections: readonly unknown[];
  statusPageCollectionMembers: readonly unknown[];
  signupInvitations: readonly unknown[];
};

export type AccountExportDocument = Record<string, unknown>;

const PROJECT_SETTINGS = [
  "sourceProvider",
  "rootDir",
  "workloadKind",
  "deploymentMode",
  "deployStrategy",
  "imageRef",
  "pullPolicy",
  "hasVolumes",
  "dockerfilePath",
  "composeFilePath",
  "composeService",
  "containerPort",
  "prebuiltImage",
  "dockerTargetStage",
  "privateSubmodules",
  "watchPathsInclude",
  "watchPathsExclude",
  "installCommand",
  "buildCommand",
  "startCommand",
  "releaseCommand",
  "outputDir",
  "buildLocation",
  "port",
  "listenPort",
  "servicePorts",
  "internalDomain",
  "healthPath",
  "healthTimeoutSeconds",
  "healthIntervalSeconds",
  "healthDeployIntervalSeconds",
  "healthDeployWaitSeconds",
  "stoppedAt",
  "autoDeploy",
  "notifyOn",
  "monitorState",
  "monitorSince",
  "monitorFailures",
  "alertDiskPct",
  "alertMemPct",
  "alertCpuPct",
  "alertFailures",
  "alertSlowMs",
  "alertOnDown",
  "alertOnRecovery",
  "alertOnResource",
  "alertOnDeploy",
  "alertMutedUntil",
  "alertMutedForever",
  "homepageFeed",
  "deletionProtected",
] as const;

function row(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function pick(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const source = row(value);
  return Object.fromEntries(keys.flatMap((key) => key in source ? [[key, source[key]]] : []));
}

function iso(value: unknown): unknown {
  return value instanceof Date ? value.toISOString() : value;
}

function parseJson(value: unknown, fallback: unknown = null): unknown {
  if (typeof value !== "string") return value ?? fallback;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return fallback;
  }
}

function safeRepo(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return value.replace(/^([^:]+:\/\/)[^/@]+@/, "$1").split(/[?#]/, 1)[0];
  }
}

function maskedHost(value: unknown): string {
  if (typeof value !== "string" || !value) return "Hidden destination";
  const labels = value.split(".");
  if (labels.length < 2) return "••••";
  return `••••.${labels.slice(-2).join(".")}`;
}

function redactUrls(value: string): string {
  return value.replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted URL]");
}

function safeAuditMeta(value: unknown): unknown {
  const parsed = parseJson(value);
  const scrub = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(scrub);
    if (entry !== null && typeof entry === "object") {
      return Object.fromEntries(
        Object.entries(entry as Record<string, unknown>)
          .filter(([key]) => !/(?:token|secret|password|hash|key|credential|url|uri)/i.test(key))
          .map(([key, child]) => [key, scrub(child)])
      );
    }
    if (typeof entry === "string") return redactUrls(entry);
    return entry;
  };
  return scrub(parsed);
}

/** Build the downloadable document from explicitly selected, non-secret data. This function performs no I/O. */
export function buildAccountExport(input: AccountExportInput): AccountExportDocument {
  const profile = input.profile;
  const separator = profile.hackClubId.indexOf(":");
  const signInKind = separator < 0 ? "hackclub" : profile.hackClubId.slice(0, separator);

  const projects = input.projects.map((value) => {
    const source = row(value);
    const settings = pick(source, PROJECT_SETTINGS);
    for (const key of ["watchPathsInclude", "watchPathsExclude"] as const) {
      if (key in settings) settings[key] = parseJson(settings[key], []);
    }
    if ("servicePorts" in settings) settings.servicePorts = parseJson(settings.servicePorts, null);
    return {
      id: source.id,
      serverId: source.serverId,
      organizationId: source.orgId,
      slug: source.slug,
      name: source.name,
      repo: source.repoFullName ?? safeRepo(source.repoUrl),
      branch: source.productionBranch,
      runtime: source.runtime,
      settings,
      createdAt: iso(source.createdAt),
      updatedAt: iso(source.updatedAt),
    };
  });

  return {
    schemaVersion: ACCOUNT_EXPORT_SCHEMA_VERSION,
    profile: {
      id: profile.id,
      name: profile.name,
      email: profile.email,
      signInKind,
      createdAt: iso(profile.createdAt),
    },
    servers: input.servers.map((value) => ({
      ...pick(value, ["id", "host", "port", "nestUsername", "status"]),
    })),
    githubInstallations: input.githubInstallations.map((value) => ({
      ...pick(value, ["id", "accountLogin", "accountType", "createdAt"]),
      createdAt: iso(row(value).createdAt),
    })),
    providerConnections: input.providerConnections.map((value) => ({
      ...pick(value, ["id", "provider", "label", "host", "createdAt"]),
      createdAt: iso(row(value).createdAt),
    })),
    registryCredentials: input.registryCredentials.map((value) => ({
      ...pick(value, ["id", "host", "createdAt", "updatedAt"]),
      createdAt: iso(row(value).createdAt),
      updatedAt: iso(row(value).updatedAt),
    })),
    databases: input.databases.map((value) => ({
      ...pick(value, ["id", "serverId", "projectId", "name", "engine", "version", "hostPort", "envName", "backupHour", "backupKeep", "state", "stoppedAt", "createdAt", "updatedAt"]),
      stoppedAt: iso(row(value).stoppedAt),
      createdAt: iso(row(value).createdAt),
      updatedAt: iso(row(value).updatedAt),
    })),
    sshKeys: input.sshKeys.map((value) => ({
      ...pick(value, ["id", "projectId", "kind", "name", "fingerprint", "externalId", "createdAt", "revokedAt"]),
      createdAt: iso(row(value).createdAt),
      revokedAt: iso(row(value).revokedAt),
    })),
    projects,
    projectMemberships: input.projectMemberships.map((value) => ({
      ...pick(value, ["projectId", "role", "createdAt"]),
      createdAt: iso(row(value).createdAt),
    })),
    environmentVariables: input.environmentVariables.map((value) => ({
      ...pick(value, ["projectId", "setId", "setName", "name", "target", "createdAt"]),
      createdAt: iso(row(value).createdAt),
    })),
    sharedEnvironmentSets: input.sharedEnvironmentSets.map((value) => ({
      ...pick(value, ["id", "name", "isDefault", "createdAt", "updatedAt"]),
      createdAt: iso(row(value).createdAt),
      updatedAt: iso(row(value).updatedAt),
    })),
    deployments: input.deployments.map((value) => {
      const source = row(value);
      return {
        id: source.id,
        projectId: source.projectId,
        status: source.state,
        commit: source.commitSha,
        createdAt: iso(source.createdAt),
        startedAt: iso(source.startedAt),
        finishedAt: iso(source.finishedAt),
      };
    }),
    domains: input.domains.map((value) => ({
      ...pick(value, ["id", "projectId", "serverId", "domain", "port", "status", "lastCheckedAt", "createdAt", "updatedAt"]),
      lastCheckedAt: iso(row(value).lastCheckedAt),
      createdAt: iso(row(value).createdAt),
      updatedAt: iso(row(value).updatedAt),
    })),
    notificationSettings: {
      destinations: input.notificationDestinations.map((value) => {
        const source = row(value);
        return {
          id: source.id,
          name: source.name,
          kind: source.kind,
          destination: maskedHost(source.host),
          enabled: source.enabled,
          createdAt: iso(source.createdAt),
          updatedAt: iso(source.updatedAt),
        };
      }),
      routes: input.notificationRoutes.map((value) => {
        const source = row(value);
        return {
          id: source.id,
          projectId: source.projectId,
          destinationId: source.destinationId,
          events: parseJson(source.events, []),
          createdAt: iso(source.createdAt),
          updatedAt: iso(source.updatedAt),
        };
      }),
      webhooks: input.webhooks.map((value) => {
        const source = row(value);
        return {
          id: source.id,
          projectId: source.projectId,
          events: parseJson(source.events, []),
          active: source.active,
          createdAt: iso(source.createdAt),
          updatedAt: iso(source.updatedAt),
          secretRotatedAt: iso(source.secretRotatedAt),
        };
      }),
    },
    apiTokens: input.apiTokens.map((value) => {
      const source = row(value);
      return {
        id: source.id,
        name: source.name,
        scopes: parseJson(source.scopes, []),
        createdAt: iso(source.createdAt),
        lastUsedAt: iso(source.lastUsedAt),
      };
    }),
    oauthClients: input.oauthClients.map((value) => {
      const source = row(value);
      const redirects = parseJson(source.redirectUris, []);
      return {
        id: source.id,
        name: source.name,
        clientId: source.clientId,
        redirectUris: Array.isArray(redirects) ? redirects.map(safeRepo) : [],
        scopes: parseJson(source.scopes, []),
        createdAt: iso(source.createdAt),
      };
    }),
    oauthTokens: input.oauthTokens.map((value) => {
      const source = row(value);
      return {
        id: source.id,
        clientId: source.clientId,
        scopes: parseJson(source.scopes, []),
        createdAt: iso(source.createdAt),
        expiresAt: iso(source.expiresAt),
      };
    }),
    oauthRefreshTokens: input.oauthRefreshTokens.map((value) => {
      const source = row(value);
      return {
        id: source.id,
        clientId: source.clientId,
        scopes: parseJson(source.scopes, []),
        createdAt: iso(source.createdAt),
        expiresAt: iso(source.expiresAt),
        usedAt: iso(source.usedAt),
      };
    }),
    sessions: input.sessions.map((value) => ({
      ...pick(value, ["handle", "userAgent", "createdAt", "expiresAt"]),
      createdAt: iso(row(value).createdAt),
      expiresAt: iso(row(value).expiresAt),
    })),
    passkeys: input.passkeys.map((value) => ({
      ...pick(value, ["id", "name", "backedUp", "createdAt", "lastUsedAt"]),
      createdAt: iso(row(value).createdAt),
      lastUsedAt: iso(row(value).lastUsedAt),
    })),
    auditEntries: input.auditEntries.map((value) => {
      const source = row(value);
      return {
        id: source.id,
        actorId: source.userId,
        action: source.action,
        target: typeof source.target === "string" ? redactUrls(source.target) : source.target,
        level: source.level,
        organizationId: source.orgId,
        at: iso(source.at),
        detail: safeAuditMeta(source.meta),
      };
    }),
    organizationMemberships: input.organizationMemberships.map((value) => ({
      ...pick(value, ["organizationId", "name", "slug", "role", "createdAt"]),
      createdAt: iso(row(value).createdAt),
    })),
    organizationInvitations: input.organizationInvitations.map((value) => ({
      ...pick(value, ["id", "organizationId", "email", "role"]),
      createdAt: iso(row(value).createdAt),
      expiresAt: iso(row(value).expiresAt),
      acceptedAt: iso(row(value).acceptedAt),
      cancelledAt: iso(row(value).cancelledAt),
    })),
    preferences: input.preferences === null ? null : {
      ...pick(input.preferences, [
        "theme", "accent", "matchDevice", "lightPreset", "darkPreset", "density", "reducedMotion", "defaultBranch",
        "displayName", "avatar", "analyticsDefaults", "onboarding", "showNamePublic", "updatedAt",
      ]),
      analyticsDefaults: parseJson(row(input.preferences).analyticsDefaults, {}),
      onboarding: parseJson(row(input.preferences).onboarding, {}),
      updatedAt: iso(row(input.preferences).updatedAt),
    },
    themes: input.themes.map((value) => {
      const source = row(value);
      return {
        ...pick(value, ["id", "name", "scheme", "createdAt", "updatedAt"]),
        tokens: parseJson(source.tokens, {}),
        createdAt: iso(source.createdAt),
        updatedAt: iso(source.updatedAt),
      };
    }),
    deletedProjects: input.deletedProjects.map((value) => ({
      ...pick(value, ["projectId", "name", "slug", "serverId", "deletedAt", "purgeAt"]),
      deletedAt: iso(row(value).deletedAt),
      purgeAt: iso(row(value).purgeAt),
    })),
    instanceAdmin: input.instanceAdmin === null ? null : {
      ...pick(input.instanceAdmin, ["grantedAt"]),
      grantedAt: iso(row(input.instanceAdmin).grantedAt),
    },
    adoptionPlans: input.adoptionPlans.map((value) => ({
      ...pick(value, ["id", "projectId", "state", "createdAt", "expiresAt", "confirmedAt"]),
      createdAt: iso(row(value).createdAt),
      expiresAt: iso(row(value).expiresAt),
      confirmedAt: iso(row(value).confirmedAt),
    })),
    announcementDismissals: input.announcementDismissals.map((value) => ({
      ...pick(value, ["announcementId", "dismissedAt"]),
      dismissedAt: iso(row(value).dismissedAt),
    })),
    forumVotes: input.forumVotes.map((value) => ({
      ...pick(value, ["threadId", "createdAt"]),
      createdAt: iso(row(value).createdAt),
    })),
    greenhouseWorkspaces: input.greenhouseWorkspaces.map((value) => ({
      ...pick(value, ["id", "projectId", "title", "goal", "branch", "status", "createdAt", "updatedAt"]),
      createdAt: iso(row(value).createdAt),
      updatedAt: iso(row(value).updatedAt),
    })),
    statusPageCollections: input.statusPageCollections.map((value) => {
      const source = row(value);
      const id = source.id;
      return {
        ...pick(value, ["id", "name", "createdAt", "updatedAt"]),
        createdAt: iso(source.createdAt),
        updatedAt: iso(source.updatedAt),
        projects: input.statusPageCollectionMembers
          .filter((member) => row(member).collectionId === id)
          .map((member) => pick(member, ["projectId", "position"])),
      };
    }),
    signupInvitations: input.signupInvitations.map((value) => ({
      ...pick(value, ["id", "email", "createdAt", "expiresAt", "usedAt"]),
      createdAt: iso(row(value).createdAt),
      expiresAt: iso(row(value).expiresAt),
      usedAt: iso(row(value).usedAt),
    })),
  };
}

function* jsonChunks(value: unknown): Generator<string> {
  if (value instanceof Date) {
    yield JSON.stringify(value.toISOString());
    return;
  }
  if (value === null || typeof value !== "object") {
    yield JSON.stringify(value) ?? "null";
    return;
  }
  if (Array.isArray(value)) {
    yield "[";
    for (let index = 0; index < value.length; index++) {
      if (index > 0) yield ",";
      yield* jsonChunks(value[index]);
    }
    yield "]";
    return;
  }
  yield "{";
  let first = true;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (child === undefined) continue;
    if (!first) yield ",";
    first = false;
    yield `${JSON.stringify(key)}:`;
    yield* jsonChunks(child);
  }
  yield "}";
}

function takeUtf8Prefix(value: string, maxBytes: number): { text: string; bytes: number } {
  let chars = 0;
  let bytes = 0;
  for (const character of value) {
    const point = character.codePointAt(0)!;
    const size = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (chars > 0 && bytes + size > maxBytes) break;
    chars += character.length;
    bytes += size;
  }
  return { text: value.slice(0, chars), bytes };
}

/** Serialize the document incrementally as one JSON value, with bounded output chunks. */
export function streamAccountExport(document: AccountExportDocument): ReadableStream<Uint8Array> {
  const iterator = jsonChunks(document);
  const encoder = new TextEncoder();
  const maxChunkBytes = 16_384;
  let pending = "";
  let pendingBytes = 0;
  let finished = false;
  return new ReadableStream({
    pull(controller) {
      try {
        while (pendingBytes < maxChunkBytes && !finished) {
          const next = iterator.next();
          if (next.done) {
            finished = true;
          } else {
            pending += next.value;
            pendingBytes += encoder.encode(next.value).byteLength;
          }
        }
        if (pending.length) {
          const part = takeUtf8Prefix(pending, maxChunkBytes);
          controller.enqueue(encoder.encode(part.text));
          pending = pending.slice(part.text.length);
          pendingBytes -= part.bytes;
          return;
        }
        if (finished) controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
}
