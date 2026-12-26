import { desc, eq } from "drizzle-orm";
import { getDb, schema } from "@/server/db";
import { maybePruneAuditLog } from "@/server/audit-retention";

/** Audit writes are best-effort so a logging failure cannot block the action. */
export type AuditLevel = "app" | "organization" | "instance";

/** `app` by default; organization entries include `orgId`. */
export type AuditScope = { level: AuditLevel; orgId?: string | null };

/** A readable, value-free list of environment variable names for an audit row. */
export function auditKeyNames(keys: readonly string[]): string | undefined {
  const names = [...new Set(keys.map((key) => key.trim()).filter(Boolean))].sort();
  return names.length ? names.join(", ") : undefined;
}

export async function audit(
  userId: string | null,
  action: string,
  target?: string | null,
  meta?: Record<string, string | number | boolean | null>,
  scope: AuditScope = { level: "app" },
  /** When it happened, if that was before it was noticed. */
  at = new Date()
) {
  try {
    const db = await getDb();
    await db.insert(schema.auditLog).values({
      userId,
      action,
      target: target ?? null,
      meta: meta ? JSON.stringify(meta) : null,
      level: scope.level,
      orgId: scope.orgId ?? null,
      at,
    });
    await maybePruneAuditLog();
  } catch (err) {
    console.warn("audit write failed", err instanceof Error ? err.message : err);
  }
}

/** Plain-language text for each action. Unknown actions fall back to the raw name. */
export const LABELS: Record<string, string> = {
  "project.create": "Created project",
  "project.update": "Changed settings for",
  "project.delete": "Deleted project",
  "project.purge": "Removed for good after 30 days in Recently deleted:",
  "project.restore": "Restored from Recently deleted:",
  "alert_rule.create": "Added an alert rule to",
  "project.restart": "Restarted",
  "registry.create": "Added a registry login",
  "registry.update": "Changed a registry login",
  "registry.remove": "Removed a registry login",
  "project.image": "Changed the image source of",
  "project.workflow.publish": "Opened a pull request that adds the build workflow to",
  "env.set": "Saved environment variable on",
  "env.secret": "Changed the secret setting for an environment variable on",
  "env.delete": "Removed environment variable from",
  "env.replace": "Replaced environment variables on",
  "env.sets.create": "Created shared environment",
  "env.sets.rename": "Renamed shared environment",
  "env.sets.delete": "Deleted shared environment",
  "env.sets.default": "Set the default shared environment to",
  "env.sets.variables.set": "Saved shared environment variables in",
  "env.sets.variables.replace": "Replaced shared environment variables in",
  "env.sets.variables.delete": "Removed shared environment variables from",
  "envset.create": "Created an environment set",
  "envset.update": "Changed an environment set",
  "envset.delete": "Deleted an environment set",
  "envset.set": "Saved a shared variable on",
  "envset.unset": "Removed a shared variable from",
  "registry.set": "Saved a registry credential for",
  "registry.delete": "Removed a registry credential from",
  "deploy.redeploy": "Redeployed",
  "deploy.archive": "Started an archive deployment of",
  "deploy.rollback": "Rolled back",
  "deploy.cancel": "Canceled a deployment of",
  "deployment.start": "Started",
  "deployment.stop": "Stopped",
  "deployment.restart": "Restarted",
  "deployment.scale": "Scaled",
  "deploy.preview_delete": "Deleted a preview deployment of",
  "hook.trigger": "Deployed through the deploy hook for",
  "hook.create": "Created a deploy hook for",
  "hook.revoke": "Revoked the deploy hook for",
  "push_webhook.create": "Made a new push webhook secret for",
  "push_webhook.remove": "Turned off push deploys for",
  "job.create": "Added a scheduled job to",
  "job.update": "Changed a scheduled job of",
  "job.delete": "Removed a scheduled job from",
  "job.run": "Ran a scheduled job of",
  // Written by the single upload token that GitHub builds used before scoped credentials; kept so old rows still read well.
  "build_token.create": "Made a new build upload token for",
  "build_credentials.create": "Made new build credentials for",
  "build_credentials.revoke": "Removed the build credentials of",
  "domain.add": "Added domain",
  "domain.remove": "Removed domain",
  "server.rotate_key": "Replaced the SSH key for",
  "server.build_memory": "Changed the build memory limit for",
  "server.build_cpu": "Changed the build CPU limit for",
  "server.build_cache_clear": "Cleared the Docker build cache on",
  "server.build_cache_clear_failed": "Tried to clear the Docker build cache on",
  "resource-limits.set": "Changed resource limits for",
  "project.cleanup_request": "Scheduled project cleanup for",
  "account.cleanup_request": "Scheduled account cleanup",
  "account.cleanup_cancel_failed": "Dropped a failed cleanup after acknowledging possibly-unremoved projects",
  "admin.maintenance": "Changed maintenance settings",
  "settings.update": "Changed the instance flag",
  "admin.grant": "Made someone an administrator",
  "host.grant_admin": "Granted instance administration from the host",
  "host.revoke_admin": "Removed instance administration from the host",
  "host.set_password": "Set a password from the host",
  "host.revoke_sessions": "Revoked sessions from the host",
  "backup.run": "Created a database backup",
  "backup.failed": "Database backup failed",
  "backup.check": "Checked that a database backup can be restored",
  "backup.upload": "Copied a database backup to S3 storage",
  "host.login_link": "Created a sign-in link from the host",
  "account.register": "Created an account",
  "account.session_trimmed": "Removed older sign-in sessions to meet the per-account limit",
  "signup_invite.create": "Created a sign-up invitation",
  "signup_invite.list": "Viewed sign-up invitations",
  "signup_invite.revoke": "Revoked a sign-up invitation",
  "signup_invite.accept": "Used a sign-up invitation",
  "instance.claim": "Claimed this instance as its first administrator",
  "admin.ban": "Banned an account",
  "admin.unban": "Lifted a ban on an account",
  "org.create": "Created organization",
  "org.rename": "Renamed organization",
  "org.leave": "Left organization",
  "org.invite": "Invited someone to an organization",
  "org.invite.resend": "Sent a new invitation for an organization",
  "org.invite.cancel": "Cancelled an invitation to an organization",
  "org.join": "Joined an organization",
  "project.move": "Moved",
  "project.receive": "Brought into an organization:",
  "project.connection": "Replaced the Git connection of",
  "project.transfer.request": "Asked to hand over ownership of",
  "project.transfer.accept": "Accepted ownership of",
  "project.transfer.decline": "Declined ownership of",
  "project.transfer.cancel": "Cancelled an ownership handover of",
  "admin.revoke": "Removed an administrator",
  "graft.enable": "Enabled an Egg app",
  "graft.disable": "Disabled an Egg app",
  "graft.announcement.create": "Created an announcement",
  "graft.announcement.update": "Updated an announcement",
  "graft.announcement.delete": "Deleted an announcement",
  "graft.forum.moderate": "Moderated a forum topic",
  "graft.greenhouse.delete": "Removed a Greenhouse workspace",
  "security_report.list": "Viewed the security report inbox",
  "security_report.read": "Read a security report",
  "security_report.status": "Changed a security report status",
  "security_report.delete": "Deleted a security report",
  "security_report.capacity_low": "Warned that the security report inbox is nearly full",
  "security_report.source": "Counted an anonymous security report submission",
  "security.scan": "Ran a configuration security review on",
  "server.disconnect": "Disconnected",
  "domain.update": "Changed domain",
  "analytics.enable": "Turned on analytics for",
  "analytics.disable": "Turned off analytics for",
  "analytics.settings": "Changed what analytics records for",
  "statistics.settings": "Changed which statistics show for",
  "status.enable": "Published a status page for",
  "status.disable": "Unpublished the status page for",
  "homepage_feed.enable": "Showed on the Egg homepage the deployments of",
  "homepage_feed.disable": "Stopped showing on the Egg homepage the deployments of",
  "account.session_revoke": "Signed out another browser",
  "account.sessions_revoke_all": "Signed out all other browsers",
  "account.export": "Downloaded account data",
  "account.passkey_add": "Added a passkey",
  "account.passkey_rename": "Renamed a passkey",
  "account.passkey_remove": "Removed a passkey",
  "monitor.down": "Detected downtime on",
  "monitor.up": "Detected recovery of",
  "monitor.stopped": "Ended the recorded downtime of",
  "monitor.unreachable": "Lost contact with the server of",
  "monitor.reachable": "Reached the server again for",
  "alert_rule.update": "Changed an alert rule of",
  "alert_rule.delete": "Removed an alert rule from",
  "alert_rule.fire": "Alert rule fired on",
  "alert_rule.resolve": "Alert rule recovered on",
  "container.orphan_remove": "Removed a leftover from the container",
  "terminal.open": "Opened a terminal on",
  "terminal.close": "Closed a terminal on",
  "token.create": "Created an access token",
  "token.revoke": "Revoked an access token",
  "token.update": "Edited an access token",
  "oauth.grant": "Granted API access to",
  "oauth.deny": "Denied API access to",
  "key.create": "Created SSH key",
  "key.revoke": "Revoked SSH key",
  "key.rotate": "Replaced an SSH key for",
  "auth.reauth": "Confirmed sign-in",
  "auth.login_link_create": "Created a one-time sign-in link for",
  "auth.login_link_use": "Signed in with a one-time link",
  "deploy.trigger": "Started a deployment of",
  "deploy.from_github_url": "Started a deployment from a GitHub URL for",
  "deploy.reconcile": "Recovered a missed GitHub deployment of",
  "adoption.plan": "Planned an existing app import for",
  "adoption.confirm_attempt": "Confirmed an existing app import for",
  "adoption.complete": "Imported an existing app into",
  "adoption.failed": "Recorded a failed app import for",
  "admin.recovery.inspect": "Inspected interrupted backend work",
  "admin.recovery.attempt": "Started recovery of interrupted work",
  "admin.recovery.complete": "Recovered interrupted backend work",
  "admin.recovery.failed": "Recorded an unsuccessful recovery",
  "file.write": "Saved a file on",
  "file.mkdir": "Created a folder on",
  "file.rename": "Renamed a file on",
  "file.delete": "Deleted a file on",
  "container.permissions": "Changed container permissions for",
  "terminal.revoked": "Closed a terminal after a sign-out on",
  "webhook.create": "Created a webhook",
  "webhook.update": "Changed a webhook",
  "webhook.delete": "Deleted a webhook",
  "webhook.rotate": "Replaced the secret of a webhook",
  "webhook.test": "Sent a test message to a webhook",
  "destination.create": "Created a notification destination",
  "destination.update": "Changed a notification destination",
  "destination.delete": "Deleted a notification destination",
  "destination.test": "Sent a test message to a notification destination",
  "destination.replay": "Replayed failed deliveries to",
  "destination.route": "Routed notifications of",
  "destination.unroute": "Stopped routing notifications of",
  "provider.disconnect": "Disconnected a provider",
};

export function describeAction(action: string): string {
  return LABELS[action] ?? action;
}

export type ActivityEntry = {
  id: number;
  action: string;
  label: string;
  target: string | null;
  detail: string | null;
  at: string;
};

/** The signed-in user's own recent activity, newest first. */
export async function listActivity(userId: string, limit = 100): Promise<ActivityEntry[]> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(schema.auditLog)
    .where(eq(schema.auditLog.userId, userId))
    .orderBy(desc(schema.auditLog.at), desc(schema.auditLog.id))
    .limit(Math.min(Math.max(limit, 1), 500));

  // Targets are project ids for most actions; show names instead.
  const projects = await db
    .select({ id: schema.projects.id, name: schema.projects.name })
    .from(schema.projects)
    .where(eq(schema.projects.userId, userId));
  const names = new Map(projects.map((p) => [p.id, p.name]));

  return rows.map((r) => {
    let detail: string | null = null;
    if (r.meta) {
      try {
        const m = JSON.parse(r.meta) as Record<string, unknown>;
        detail = Object.entries(m)
          .map(([k, v]) => `${k}: ${String(v)}`)
          .join(", ");
      } catch {
        detail = null;
      }
    }
    return {
      id: r.id,
      action: r.action,
      label: describeAction(r.action),
      target: r.target ? (names.get(r.target) ?? r.target) : null,
      detail,
      at: r.at.toISOString(),
    };
  });
}
