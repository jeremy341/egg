import { and, desc, eq, inArray, or } from "drizzle-orm";
import { sessionHandle } from "@/server/account";
import { getDb, schema } from "@/server/db";
import { notFound } from "@/server/http";
import type { AccountExportInput } from "@/server/account-export";

/** Load only the fields used by the personal-data export; credential columns are deliberately never selected. */
export async function loadAccountExportInput(userId: string): Promise<AccountExportInput> {
  const db = await getDb();
  const profile = await db
    .select({
      id: schema.users.id,
      name: schema.users.name,
      email: schema.users.email,
      hackClubId: schema.users.hackClubId,
      createdAt: schema.users.createdAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .get();
  if (!profile) throw notFound("Account not found");

  const [
    servers,
    githubInstallations,
    providerConnections,
    registryCredentials,
    sshKeys,
    projects,
    projectMemberships,
    projectVariables,
    sharedEnvironmentSets,
    deployments,
    domains,
    notificationDestinations,
    notificationRoutes,
    webhooks,
    apiTokens,
    oauthClients,
    oauthTokens,
    oauthRefreshTokens,
    sessions,
    auditEntries,
    organizationMemberships,
    preferences,
    themes,
    deletedProjects,
    instanceAdmin,
    adoptionPlans,
    announcementDismissals,
    forumVotes,
    greenhouseWorkspaces,
    statusPageCollections,
    signupInvitations,
  ] = await Promise.all([
    db.select({
      id: schema.servers.id,
      host: schema.servers.host,
      port: schema.servers.port,
      nestUsername: schema.servers.nestUsername,
      status: schema.servers.status,
    }).from(schema.servers).where(eq(schema.servers.userId, userId)),
    db.select({
      id: schema.githubInstallations.id,
      accountLogin: schema.githubInstallations.accountLogin,
      accountType: schema.githubInstallations.accountType,
      createdAt: schema.githubInstallations.createdAt,
    }).from(schema.githubInstallations).where(eq(schema.githubInstallations.userId, userId)),
    db.select({
      id: schema.providerConnections.id,
      provider: schema.providerConnections.provider,
      label: schema.providerConnections.label,
      host: schema.providerConnections.host,
      createdAt: schema.providerConnections.createdAt,
    }).from(schema.providerConnections).where(eq(schema.providerConnections.userId, userId)),
    db.select({
      id: schema.registryCredentials.id,
      host: schema.registryCredentials.host,
      createdAt: schema.registryCredentials.createdAt,
      updatedAt: schema.registryCredentials.updatedAt,
    }).from(schema.registryCredentials).where(eq(schema.registryCredentials.userId, userId)),
    db.select({
      id: schema.sshKeys.id,
      projectId: schema.sshKeys.projectId,
      kind: schema.sshKeys.kind,
      name: schema.sshKeys.name,
      fingerprint: schema.sshKeys.fingerprint,
      externalId: schema.sshKeys.externalId,
      createdAt: schema.sshKeys.createdAt,
      revokedAt: schema.sshKeys.revokedAt,
    }).from(schema.sshKeys).where(eq(schema.sshKeys.userId, userId)),
    db.select({
      id: schema.projects.id,
      serverId: schema.projects.serverId,
      orgId: schema.projects.orgId,
      slug: schema.projects.slug,
      name: schema.projects.name,
      repoFullName: schema.projects.repoFullName,
      repoUrl: schema.projects.repoUrl,
      sourceProvider: schema.projects.sourceProvider,
      productionBranch: schema.projects.productionBranch,
      runtime: schema.projects.runtime,
      rootDir: schema.projects.rootDir,
      workloadKind: schema.projects.workloadKind,
      deploymentMode: schema.projects.deploymentMode,
      deployStrategy: schema.projects.deployStrategy,
      imageRef: schema.projects.imageRef,
      pullPolicy: schema.projects.pullPolicy,
      hasVolumes: schema.projects.hasVolumes,
      dockerfilePath: schema.projects.dockerfilePath,
      composeFilePath: schema.projects.composeFilePath,
      composeService: schema.projects.composeService,
      containerPort: schema.projects.containerPort,
      prebuiltImage: schema.projects.prebuiltImage,
      dockerTargetStage: schema.projects.dockerTargetStage,
      watchPathsInclude: schema.projects.watchPathsInclude,
      watchPathsExclude: schema.projects.watchPathsExclude,
      installCommand: schema.projects.installCommand,
      buildCommand: schema.projects.buildCommand,
      startCommand: schema.projects.startCommand,
      outputDir: schema.projects.outputDir,
      buildLocation: schema.projects.buildLocation,
      port: schema.projects.port,
      listenPort: schema.projects.listenPort,
      servicePorts: schema.projects.servicePorts,
      internalDomain: schema.projects.internalDomain,
      healthPath: schema.projects.healthPath,
      autoDeploy: schema.projects.autoDeploy,
      notifyOn: schema.projects.notifyOn,
      monitorState: schema.projects.monitorState,
      monitorSince: schema.projects.monitorSince,
      monitorFailures: schema.projects.monitorFailures,
      alertDiskPct: schema.projects.alertDiskPct,
      alertMemPct: schema.projects.alertMemPct,
      alertCpuPct: schema.projects.alertCpuPct,
      alertFailures: schema.projects.alertFailures,
      alertSlowMs: schema.projects.alertSlowMs,
      alertOnDown: schema.projects.alertOnDown,
      alertOnRecovery: schema.projects.alertOnRecovery,
      alertOnResource: schema.projects.alertOnResource,
      alertOnDeploy: schema.projects.alertOnDeploy,
      alertMutedUntil: schema.projects.alertMutedUntil,
      alertMutedForever: schema.projects.alertMutedForever,
      homepageFeed: schema.projects.homepageFeed,
      deletionProtected: schema.projects.deletionProtected,
      createdAt: schema.projects.createdAt,
      updatedAt: schema.projects.updatedAt,
    }).from(schema.projects).where(eq(schema.projects.userId, userId)),
    db.select({
      projectId: schema.projectMembers.projectId,
      slug: schema.projects.slug,
      name: schema.projects.name,
      role: schema.projectMembers.role,
      createdAt: schema.projectMembers.createdAt,
    }).from(schema.projectMembers)
      .innerJoin(schema.projects, eq(schema.projects.id, schema.projectMembers.projectId))
      .where(eq(schema.projectMembers.userId, userId)),
    db.select({
      projectId: schema.envVars.projectId,
      name: schema.envVars.key,
      target: schema.envVars.target,
      createdAt: schema.envVars.createdAt,
    }).from(schema.envVars)
      .innerJoin(schema.projects, eq(schema.projects.id, schema.envVars.projectId))
      .where(eq(schema.projects.userId, userId)),
    db.select({
      id: schema.sharedEnvSets.id,
      name: schema.sharedEnvSets.name,
      isDefault: schema.sharedEnvSets.isDefault,
      createdAt: schema.sharedEnvSets.createdAt,
      updatedAt: schema.sharedEnvSets.updatedAt,
    }).from(schema.sharedEnvSets).where(eq(schema.sharedEnvSets.userId, userId)),
    db.select({
      id: schema.deployments.id,
      projectId: schema.deployments.projectId,
      state: schema.deployments.state,
      commitSha: schema.deployments.commitSha,
      createdAt: schema.deployments.createdAt,
      startedAt: schema.deployments.startedAt,
      finishedAt: schema.deployments.finishedAt,
    }).from(schema.deployments)
      .innerJoin(schema.projects, eq(schema.projects.id, schema.deployments.projectId))
      .where(eq(schema.projects.userId, userId))
      .orderBy(desc(schema.deployments.createdAt), desc(schema.deployments.id)),
    db.select({
      id: schema.domains.id,
      projectId: schema.domains.projectId,
      serverId: schema.domains.serverId,
      domain: schema.domains.domain,
      port: schema.domains.port,
      status: schema.domains.status,
      lastCheckedAt: schema.domains.lastCheckedAt,
      createdAt: schema.domains.createdAt,
      updatedAt: schema.domains.updatedAt,
    }).from(schema.domains).where(eq(schema.domains.userId, userId)),
    db.select({
      id: schema.notificationDestinations.id,
      name: schema.notificationDestinations.name,
      kind: schema.notificationDestinations.kind,
      host: schema.notificationDestinations.host,
      enabled: schema.notificationDestinations.enabled,
      createdAt: schema.notificationDestinations.createdAt,
      updatedAt: schema.notificationDestinations.updatedAt,
    }).from(schema.notificationDestinations).where(eq(schema.notificationDestinations.userId, userId)),
    db.select({
      id: schema.projectNotificationRoutes.id,
      projectId: schema.projectNotificationRoutes.projectId,
      destinationId: schema.projectNotificationRoutes.destinationId,
      events: schema.projectNotificationRoutes.events,
      createdAt: schema.projectNotificationRoutes.createdAt,
      updatedAt: schema.projectNotificationRoutes.updatedAt,
    }).from(schema.projectNotificationRoutes)
      .innerJoin(schema.projects, eq(schema.projects.id, schema.projectNotificationRoutes.projectId))
      .innerJoin(schema.notificationDestinations, eq(schema.notificationDestinations.id, schema.projectNotificationRoutes.destinationId))
      .where(and(
        eq(schema.projects.userId, userId),
        eq(schema.notificationDestinations.userId, userId),
      )),
    db.select({
      id: schema.webhooks.id,
      projectId: schema.webhooks.projectId,
      events: schema.webhooks.events,
      active: schema.webhooks.active,
      createdAt: schema.webhooks.createdAt,
      updatedAt: schema.webhooks.updatedAt,
      secretRotatedAt: schema.webhooks.secretRotatedAt,
    }).from(schema.webhooks).where(eq(schema.webhooks.userId, userId)),
    db.select({
      id: schema.apiTokens.id,
      name: schema.apiTokens.name,
      scopes: schema.apiTokens.scopes,
      createdAt: schema.apiTokens.createdAt,
      lastUsedAt: schema.apiTokens.lastUsedAt,
    }).from(schema.apiTokens).where(eq(schema.apiTokens.userId, userId)),
    db.select({
      id: schema.oauthClients.id,
      name: schema.oauthClients.name,
      clientId: schema.oauthClients.clientId,
      redirectUris: schema.oauthClients.redirectUris,
      scopes: schema.oauthClients.scopes,
      createdAt: schema.oauthClients.createdAt,
    }).from(schema.oauthClients).where(eq(schema.oauthClients.userId, userId)),
    db.select({
      id: schema.oauthTokens.id,
      clientId: schema.oauthTokens.clientId,
      scopes: schema.oauthTokens.scopes,
      createdAt: schema.oauthTokens.createdAt,
      expiresAt: schema.oauthTokens.expiresAt,
    }).from(schema.oauthTokens).where(eq(schema.oauthTokens.userId, userId)),
    db.select({
      id: schema.oauthRefreshTokens.id,
      clientId: schema.oauthRefreshTokens.clientId,
      scopes: schema.oauthRefreshTokens.scopes,
      createdAt: schema.oauthRefreshTokens.createdAt,
      expiresAt: schema.oauthRefreshTokens.expiresAt,
      usedAt: schema.oauthRefreshTokens.usedAt,
    }).from(schema.oauthRefreshTokens).where(eq(schema.oauthRefreshTokens.userId, userId)),
    db.select({
      id: schema.sessions.id,
      userAgent: schema.sessions.userAgent,
      createdAt: schema.sessions.createdAt,
      expiresAt: schema.sessions.expiresAt,
    }).from(schema.sessions).where(eq(schema.sessions.userId, userId)).orderBy(desc(schema.sessions.createdAt)),
    db.select({
      id: schema.auditLog.id,
      userId: schema.auditLog.userId,
      action: schema.auditLog.action,
      target: schema.auditLog.target,
      meta: schema.auditLog.meta,
      level: schema.auditLog.level,
      orgId: schema.auditLog.orgId,
      at: schema.auditLog.at,
    }).from(schema.auditLog).where(or(eq(schema.auditLog.userId, userId), eq(schema.auditLog.target, userId)))
      .orderBy(desc(schema.auditLog.at), desc(schema.auditLog.id)),
    db.select({
      organizationId: schema.organizations.id,
      name: schema.organizations.name,
      slug: schema.organizations.slug,
      role: schema.orgMembers.role,
      createdAt: schema.orgMembers.createdAt,
    }).from(schema.orgMembers)
      .innerJoin(schema.organizations, eq(schema.organizations.id, schema.orgMembers.orgId))
      .where(eq(schema.orgMembers.userId, userId)),
    db.select({
      theme: schema.userPreferences.theme,
      accent: schema.userPreferences.accent,
      matchDevice: schema.userPreferences.matchDevice,
      lightPreset: schema.userPreferences.lightPreset,
      darkPreset: schema.userPreferences.darkPreset,
      density: schema.userPreferences.density,
      reducedMotion: schema.userPreferences.reducedMotion,
      defaultBranch: schema.userPreferences.defaultBranch,
      displayName: schema.userPreferences.displayName,
      avatar: schema.userPreferences.avatar,
      analyticsDefaults: schema.userPreferences.analyticsDefaults,
      onboarding: schema.userPreferences.onboarding,
      showNamePublic: schema.userPreferences.showNamePublic,
      updatedAt: schema.userPreferences.updatedAt,
    }).from(schema.userPreferences).where(eq(schema.userPreferences.userId, userId)).get(),
    db.select({
      id: schema.userThemes.id,
      name: schema.userThemes.name,
      scheme: schema.userThemes.scheme,
      tokens: schema.userThemes.tokens,
      createdAt: schema.userThemes.createdAt,
      updatedAt: schema.userThemes.updatedAt,
    }).from(schema.userThemes).where(eq(schema.userThemes.userId, userId)),
    db.select({
      projectId: schema.projectTrash.projectId,
      name: schema.projectTrash.name,
      slug: schema.projectTrash.slug,
      serverId: schema.projectTrash.serverId,
      deletedAt: schema.projectTrash.deletedAt,
      purgeAt: schema.projectTrash.purgeAt,
    }).from(schema.projectTrash).where(eq(schema.projectTrash.userId, userId)),
    db.select({ grantedAt: schema.instanceAdmins.grantedAt })
      .from(schema.instanceAdmins).where(eq(schema.instanceAdmins.userId, userId)).get(),
    db.select({
      id: schema.adoptionPlans.id,
      projectId: schema.adoptionPlans.projectId,
      state: schema.adoptionPlans.state,
      createdAt: schema.adoptionPlans.createdAt,
      expiresAt: schema.adoptionPlans.expiresAt,
      confirmedAt: schema.adoptionPlans.confirmedAt,
    }).from(schema.adoptionPlans).where(eq(schema.adoptionPlans.userId, userId)),
    db.select({
      announcementId: schema.graftAnnouncementDismissals.announcementId,
      dismissedAt: schema.graftAnnouncementDismissals.dismissedAt,
    }).from(schema.graftAnnouncementDismissals).where(eq(schema.graftAnnouncementDismissals.userId, userId)),
    db.select({
      threadId: schema.graftForumVotes.threadId,
      createdAt: schema.graftForumVotes.createdAt,
    }).from(schema.graftForumVotes).where(eq(schema.graftForumVotes.userId, userId)),
    db.select({
      id: schema.graftGreenhouseWorkspaces.id,
      projectId: schema.graftGreenhouseWorkspaces.projectId,
      title: schema.graftGreenhouseWorkspaces.title,
      goal: schema.graftGreenhouseWorkspaces.goal,
      branch: schema.graftGreenhouseWorkspaces.branch,
      status: schema.graftGreenhouseWorkspaces.status,
      createdAt: schema.graftGreenhouseWorkspaces.createdAt,
      updatedAt: schema.graftGreenhouseWorkspaces.updatedAt,
    }).from(schema.graftGreenhouseWorkspaces).where(eq(schema.graftGreenhouseWorkspaces.userId, userId)),
    db.select({
      id: schema.statusPageCollections.id,
      name: schema.statusPageCollections.name,
      createdAt: schema.statusPageCollections.createdAt,
      updatedAt: schema.statusPageCollections.updatedAt,
    }).from(schema.statusPageCollections).where(eq(schema.statusPageCollections.userId, userId)),
    db.select({
      id: schema.signupInvites.id,
      email: schema.signupInvites.email,
      createdAt: schema.signupInvites.createdAt,
      expiresAt: schema.signupInvites.expiresAt,
      usedAt: schema.signupInvites.usedAt,
    }).from(schema.signupInvites).where(eq(schema.signupInvites.createdBy, userId)),
  ]);

  const sharedSetIds = sharedEnvironmentSets.map((set) => set.id);
  const [sharedVariables, statusPageCollectionMembers] = await Promise.all([
    sharedSetIds.length
      ? db.select({ setId: schema.sharedEnvVars.setId, name: schema.sharedEnvVars.key, target: schema.sharedEnvVars.target, createdAt: schema.sharedEnvVars.createdAt })
        .from(schema.sharedEnvVars).where(inArray(schema.sharedEnvVars.setId, sharedSetIds))
      : Promise.resolve([]),
    statusPageCollections.length
      ? db.select({ collectionId: schema.statusPageCollectionMembers.collectionId, projectId: schema.statusPageCollectionMembers.projectId, position: schema.statusPageCollectionMembers.position })
        .from(schema.statusPageCollectionMembers)
        .where(inArray(schema.statusPageCollectionMembers.collectionId, statusPageCollections.map((collection) => collection.id)))
      : Promise.resolve([]),
  ]);

  return {
    profile,
    servers,
    githubInstallations,
    providerConnections,
    registryCredentials,
    sshKeys,
    projects,
    projectMemberships,
    environmentVariables: [
      ...projectVariables,
      ...sharedVariables.map((variable) => ({
        ...variable,
        setName: sharedEnvironmentSets.find((set) => set.id === variable.setId)?.name,
      })),
    ],
    sharedEnvironmentSets,
    deployments,
    domains,
    notificationDestinations,
    notificationRoutes,
    webhooks,
    apiTokens,
    oauthClients,
    oauthTokens,
    oauthRefreshTokens,
    sessions: sessions.map((session) => ({
      handle: sessionHandle(session.id),
      userAgent: session.userAgent,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
    })),
    auditEntries,
    organizationMemberships,
    preferences: preferences ?? null,
    themes,
    deletedProjects,
    instanceAdmin: instanceAdmin ?? null,
    adoptionPlans,
    announcementDismissals,
    forumVotes,
    greenhouseWorkspaces,
    statusPageCollections,
    statusPageCollectionMembers,
    signupInvitations,
  };
}
