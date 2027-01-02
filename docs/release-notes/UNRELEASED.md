# Unreleased

Draft release notes for the work on `feat/selfhost-independent-signin` that is not on `origin/main` yet. Nothing here has been run against a real Nest container; see [docs/release-readiness.md](../release-readiness.md) before describing any of it as production-ready.

**Proposed version: 0.2.0.** `web/package.json` still says `0.1.0` and this repository records no published release or tag, so the baseline is `origin/main`. The release adds many user-facing features and new database migrations, so it should be a minor bump. It removes no public API or CLI command in this range (see Breaking changes), so it does not need a major bump. The version has not been changed in `package.json`; the release owner should set it when cutting the release.

## Headlines

- **One-click Postgres and Redis databases** on your own server, with a generated password, daily dumps and restore. There is one copy, and the dumps stay on the same server unless off-server copies are turned on for that database (they go to the S3 storage the `BACKUP_S3_*` settings name). Needs Docker Compose. Not yet run against a real container.
- **Container image apps.** Run a registry image, including a private one, as an app without a Git repository. Needs Docker Compose. Not yet run against a real container.
- **Release command** per project, for example database migrations. It runs once per production deploy after the build and before the new release goes live. A failure or a 10-minute timeout fails the deploy and keeps the current release running. Previews and rollbacks never run it. Set it with the API's project settings or `egg deploy build-config set --release-cmd`. Not yet run against a real container.
- **Passkeys** to sign in and to confirm a recent sign-in. They need `APP_URL` on HTTPS with a domain name, or `localhost`. Resetting a password removes them.
- **Bitbucket Cloud as a Git source**, with its own signed push webhook for deploy on push. Tested against a mocked Bitbucket API only.
- **Deploy on push for GitLab, Forgejo and Codeberg.** These projects have the same kind of per-project webhook as Bitbucket. Before, their automatic deploy switch could not be turned on. Tested against sample payloads only.
- **Private Git submodules.** A deploy now fetches submodules on the repository's own host with the project's credential. A project with a connection fails to deploy when such a submodule cannot be read; before, its folder was left empty.
- **Self-hosting without Hack Club.** Sign-in can use OIDC or a local password. A first-admin claim and host-neutral labels support installs that do not use Hack Club accounts.
- **Email-code and one-time login links** for sign-in, with guessing limits on email codes.
- **Invite-only signup mode** for instances that should not accept new accounts by default.
- **Host admin recovery CLI** for an operator who has lost admin access.
- **Scheduled database backups**, a remote backup script, and a safe restore path; instance health reports whether automatic backups are on and recent.
- **Backups page** under Administration: see recent backups, make one now, and run the restore check on a backup. The check works on a temporary copy; restoring is still done on the server with Egg stopped.
- **Guided import of a running app.** From Container contents or New Project, Egg finds a systemd service that runs the project's GitHub repository, builds a test copy beside it, checks both, and switches after one confirmation. Refusals now say which requirement is not met.
- **Instance health report** and a database-backed health endpoint.
- **Prometheus metrics endpoint** for self-hosted monitoring.
- **Session management**: list and revoke sessions, browser session policy, and an admin audit export.
- **Personal data export** from the account page.
- **Signed security event webhooks** for instance-level security notices.
- **Per-server container contents dashboard**, showing what is running on each Nest container.
- **Move a project** to another organization or back to personal, from project settings or the organization page. The review shows who gains and who loses access. The project owner can also **replace its Git connection**, such as one a former member left behind. Moving now takes the project's owner, or an owner or admin of its organization, and the owner must belong to the destination; a project admin role alone is no longer enough.
- **CLI commands for existing API features**: `egg projects import-score` (Score v1b1 to a project), `egg projects security [scan]` (configuration findings), `egg projects usage`, `egg projects recommendations` (advisory right-sizing; nothing is changed) and `egg usage` (account-wide; `--window 24h|7d|30d`). Import prints the Compose path to commit and variable names only, never values. The API behind these is not new in this range.
- **Security review fixes**: one-time login links, email-code guessing limits, protection for unclaimed signups and the last admin, and webhook keys.
- **Persisted rate limits** for security-sensitive actions, so a limit survives a restart.
- **Configurable health checks.** Each project sets how long one request may take, how often the running app is checked (every 1 to 15 minutes, or the server's schedule), and how long and how often a new release is tried during a deploy. Set in the project's settings, with `egg deploy health-check set`, or through `PATCH /api/v1/deployments/{deploymentId}/health-check`. Existing projects keep today's behavior: a 3 second request, a 1 second pause and a 45 second deploy wait.
- **Stop and start an app** from the project's settings, `egg ops stop` and `egg ops start`, or the lifecycle API. A stopped app keeps its release, settings, variables, domains and data, stays off when the container restarts, is not monitored and raises no alert, and is not deployed by a push. Only Start runs it again: a deploy hook, an archive upload, a deploy, a redeploy, a rollback and a restart are refused with "This app is stopped. Press Start in its settings" (409, code `app_stopped`), and a push is skipped with the same note.
- **Backups copied off the server.** With `BACKUP_S3_*` set, every scheduled or manual database backup is also uploaded to S3-compatible storage. The Backups page shows the last copy and why one failed, and `node web/scripts/backup-s3.mjs list` and `get` fetch copies for a restore. See `docs/selfhost/README.md`.
- **Shell completion** for the CLI: `egg completion bash`, `zsh` or `powershell`.
- **Relative log timestamps**, a new choice in the log timestamps preference.
- **Clear a server's Docker build cache** from the Container page, after a confirmation. It runs `docker builder prune`, so images, containers and volumes are kept, and each clear is recorded in Activity.

- **A better browser terminal.** Up to three tabs per project, reconnect that keeps what is on screen, search, text size, full screen and more keys on touch screens. API access tokens still get one terminal per project.

## Breaking changes

No public API endpoint or CLI command is removed, but these behaviors change on upgrade:

- **Connect GitHub again.** Every GitHub link made before this release, personal ones included, has to be made again, because Egg did not record which GitHub account made it. Until then pushes are not deployed: each one leaves a failed deployment with the reason, and a banner names the projects that are waiting. Listing repositories and creating projects ask for the new link too.
- **Repository access follows your GitHub account.** Through an organization installation you can use only the private repositories your own account can read. Publishing the build workflow needs write access, and adding a deploy key needs admin.
- **`egg up` leaves out `.env` files.** Pass `--include-env` to upload them.
- **Email over SMTP with a username needs TLS** (the secure option or STARTTLS). Otherwise sending fails, including email sign-in codes. Check this before upgrading.
- **A password reset also ends API tokens and app grants**, so CI jobs need a new token.
- **Per-project roles are removed.** A project has one owner; in an organization, its owners and admins can manage it too. Anyone who held a project Admin, Member or Viewer role can no longer read or change the project, and the Members card and the `/api/projects/{id}/members` routes are gone. Old role rows stay in the database and grant nothing. A former member keeps whatever they already saw, so rotate the deploy hook and any secrets they could reach.
- **An invitation from someone who has since lost access or been suspended is refused.**
- **Project-limited API tokens** can read only the GitHub repositories linked to their projects. They cannot read the delivery log of an account-wide notification channel.
- **Only a connected server reserves a Nest username.** A server that never connected, or was disconnected, no longer does, so connecting it can fail if someone else connected that username first.
- **Turning a secret variable into a readable one needs a new value.**
- **Reading the shared variables of a project through `GET /api/projects/{id}/shared-env` is gone.** It returned secret values.
- **Deleting an account needs a sign-in from the last 5 minutes.**
- **Over HTTPS the session cookie is now `__Host-egg_session`.** Existing sessions keep working.
- **Uploaded archives with an entry under a symbolic link are refused.**
- **Confidential OAuth clients must send their secret** to the token and revoke endpoints, including for refresh. Authorization errors found before consent are shown on Egg's page and are no longer sent to the client's redirect URI.
- **Changing the SMTP host needs the password again.**
- **Registering public OAuth clients without a known caller address** is limited to 10 a minute in total.
- **Ownership transfer is refused while the app runs on the current owner's server** or uses their database or registry login, which in practice covers almost every app.
- **Account cleanup needs the account's databases deleted first**, and an account cannot be deleted when its organization would be left with only guests.
- **Removing a database is refused while Docker is not answering.** A database on a disconnected server can still be forgotten, keeping its data.
- **Metrics and API tokens.** Non-administrators see metrics for their own servers only, project-limited tokens get 403, and read-only scopes cannot send test or replayed notifications.
- **Push webhooks for GitLab, Forgejo, Codeberg and generic hosts** deploy a commit again when it is pushed to a branch again.
- **Domains.** After upgrading, press **Check** on any domain shown as pending, such as one whose port changed, so it stays yours.
- **Restoring a backup** (`restore.sh`) refuses while the worker is running, and tells you when the data folder needs `chown 1000:1000`.
- **Recovering a stuck deploy** says whether the app was left alone or is down; it does not restore the old release itself. A stuck import is cleared with the administrator action "Resolve import".
- **A new app cannot reuse the name of a deleted app** that is still on the server, and a server with deleted apps stays as a hidden disconnected record until they are purged.
- **Failed timer runs of scheduled jobs now alert.**
- **A server that cannot be reached** (three failed checks, about 15 minutes) shows its apps as unknown, leaves that time out of uptime and sends an alert.
- **"Failures only" limits only the project webhook**, notification history includes successful deploys, and replays go oldest first.
- **GitHub pushes that could not be handled** now appear as failed deployments with alerts.
- **`egg deploy rollout --wait` exits non-zero** when the rollout fails or is canceled.
- **The API keeps no 409 for an `Idempotency-Key`**, and the compact MCP server now honours the header.
- **Destructive dashboard actions ask first**, and large file downloads are limited (429 when too many run at once).

Upgrade notes:

- Database migrations `0080` to `0091` only add tables, indexes and columns (`email_login_codes`, `signup_invites`, `login_links`, `backup_runs`, `rate_limit_hits`, `session_activity`, and six `projects` columns for health checks and stopping in `0086`, each with a default or null), and later ones add indexes, passkey and database tables and further columns. `0093` to `0095` add columns for app grants, GitHub links, verified domains and release forms; `0094` rebuilds the `github_installations` table and keeps its rows. `0096` limits the unique Nest username index to servers that have connected. `0097` records each release's ports for rollback and `0098` records unreachable servers. No column removal appears in the new migrations. Migrations apply on upgrade through the existing upgrade path, but **take a database backup first** (`pnpm backup`), because rolling back the code does not roll back the new tables.
- Operators who expose the rate-limit or session behaviour should note that security-sensitive limits now persist across restarts, so a limit hit before a restart stays in effect after it.

## Operator notes

- Take a backup (`pnpm backup`) before upgrading, and follow the self-host guide in `docs/selfhost/`.
- `APP_SECRET` is stored separately from the database backup (see the [feature checklist](../design/orchard-feature-checklist.md), platform backup row), so back it up deliberately too.
- Nothing in this release has been deployed to a real Nest container. The container paths are covered by tests against a mock SSH server.
- Dependency security update: `tar` is now 8.2.4 (was 8.1.3) and `ws` is pinned to 8.23.4 (was 8.23.1), which clears the high-severity production audit advisories for both.

## Known limits (not fixed in this release)

- Real-container validation is pending: [docs/planning/09-real-container-verification.md](../planning/09-real-container-verification.md).
- The guided import covers only what its server supports: a systemd web app from a clean GitHub checkout, without an environment file. PM2, Docker, background workers and Python apps are refused, and it has not been run against a real container.
- Less SSH authority (a restricted deploy user) is not started.
- Attack-attempt findings, SSO/SCIM and a Terraform provider are not built ([feature checklist](../design/orchard-feature-checklist.md)).
