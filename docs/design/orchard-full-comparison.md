# Orchard and Egg: full feature comparison

**Checked:** 2026-12-14, against Egg `main` at `4798861d` and the whole Orchard documentation set (133 pages, taken from `llms-full.txt` on `docs.orchard.hackclub.com`).

**Why this exists.** `orchard-feature-checklist.md` compares 81 headline features. This file goes page by page through every Orchard doc section, including the AI and agent surfaces, the account pages and the operator pages, and records what Egg has. Where the two documents disagree, this one was checked against the code and the other was not (see [Corrections to earlier documents](#corrections-to-earlier-documents)).

**What this is not.** It is a read of the code, not a test run. "Have" means the code, route or screen exists on `main`. Almost nothing here has been run against a real Nest container (see `docs/nest-test-checklist.md`).

| Mark | Meaning |
| --- | --- |
| **Have** | Egg provides the user outcome. |
| **Part** | Egg provides part of it. The gap is named. |
| **Gap** | Nothing equivalent found, and it could be built. |
| **N/A** | Orchard depends on a Kubernetes control plane, managed Postgres or a gateway that Egg does not own. Building it would mean simulating something Egg cannot enforce. |
| **Egg+** | Egg has it and Orchard does not. |

## Scoreboard

Counted from the tables below (a row can be a group of closely related features).

| Area | Have | Part | Gap | N/A | Egg+ |
| --- | --- | --- | --- | --- | --- |
| 1. Deploy and build | 17 | 3 | 1 | 4 | 3 |
| 2. Run and configure | 14 | 5 | 2 | 4 | 1 |
| 3. Databases | 0 | 2 | 0 | 0 | 0 |
| 4. Observe and secure | 9 | 3 | 0 | 2 | 2 |
| 5. Teams and identity | 8 | 2 | 2 | 0 | 0 |
| 6. AI and agents | 15 | 0 | 2 | 0 | 1 |
| 7. Interfaces and extensions | 9 | 2 | 1 | 0 | 0 |
| 8. Your account | 8 | 1 | 2 | 0 | 0 |
| 9. Self-hosting and operations | 16 | 4 | 3 | 5 | 0 |
| **Total** | **96** | **22** | **13** | **15** | **7** |

**The honest summary.** On product features Egg is closer to Orchard than the older checklist said. Teams, roles, grafts, the MCP server and the CLI exist. The biggest differences are not features of the app. They are (1) Egg's multi-user sign-in used to work only through Hack Club (it now also has a generic OpenID Connect provider and password accounts, see section 9), (2) there is no one-command host install, and (3) nothing has been proven on a real container.

---

## 1. Deploy and build

| Orchard feature | Egg | Evidence and notes |
| --- | --- | --- |
| Deploy from GitHub, auto-deploy on push, GitHub App | **Have** | `github_installations`, `github_webhook_events`, `pull_request_events`; preview per pull request. |
| Path filters for auto-deploy | **Have** | Watch paths (commit `930c4240`). |
| GitLab, Gitea, Forgejo, Codeberg with auto-deploy | **Have** | `server/providers/` (gitlab, gitea, forgejo, codeberg, generic); push webhooks with commit pinning (`4dc10711`). |
| Bitbucket Cloud | **Have** | Source through the Bitbucket REST API and Git (`server/providers/bitbucket.ts`, `git-fetch.ts`). Push deploys use a per-project signed `repo:push` webhook (`server/providers/project-webhook.ts`, `/api/hooks/bitbucket/[projectId]`): `X-Hub-Signature` checked, branch updates only, commit pinning, replay guard on `X-Request-UUID`. Watch paths cannot filter these pushes because Bitbucket's payload has no changed-file list. Tested with mocked payloads and a mocked API only. |
| Replace a departed member's provider link | **Part** | Provider connections are per account (`provider_connections`). No "replace the owner's link" flow found. |
| Deploy a local folder (`orchard up`) | **Have** | `egg up <project>` (alias `egg upload`), `docs/developers/cli.md`; upload routes and archive deploys. Orchard needs S3; Egg does not. |
| Import a GitHub repo from the terminal (`orchard import`) | **Have** | `egg projects create`, `egg import` group. |
| Deploy a container image from any registry | **Have** | The "Container image" app type (`deploymentMode: "image"`) runs an image through the generated Compose path, with an account registry login, the shared health check, rollback and Stop/Start. Needs Compose on the target. [projects.ts](../../web/src/server/projects.ts), [prebuilt-compose.ts](../../web/src/server/deploy/prebuilt-compose.ts) |
| Builds without a Dockerfile | **Have** | Runtime presets: Node.js, Bun, Python, Go, Rust, Ruby, PHP, Java, static, custom. |
| Dockerfile builds, build arguments | **Have** | Build args sealed at rest. Dockerfile and Compose modes only appear when the capability probe allows them. |
| Build steps, queue, per-build logs | **Have** | One build at a time per container (`build_lock_*`), streamed logs, deployment timeline. |
| Build cache control and pruning | **Have** | Checked against the code on 2026-12-26: `server/build-cache.ts` clears Docker's build cache on a server. |
| Fast builder (Firecracker microVMs) | **N/A** | Egg builds on the target under `systemd-run` with a memory cap. |
| Private submodules | **Have** | Checked against the code on 2026-12-26: Project setting; fetched from the repository's own host only. |
| Compose stacks (each service its own app) | **Part** | A validated subset: one primary Egg service plus supporting services. Not one app per service. |
| Templates (Orchard: more than 90) | **Part** | Checked against the code on 2026-12-26: `server/templates.ts` and `/api/v1/templates` create a project from a template repo, and the `/templates` page offers them. The built-in set is small (six). |
| Publish templates to a community registry | **Gap** | Not found. |
| `score.yaml` | **Have** | Checked against the code on 2026-12-26: Imported, then re-checked on each deploy. Changes in the file are not applied. |
| Game servers (TCP/UDP, world storage) | **N/A** | Egg's model is a web or worker service with one HTTP-oriented port. |
| Health-checked deploy, automatic revert | **Have** | The new release must answer before promotion; the old one is kept and restored on failure. |
| Rolling, recreate, blue/green strategies | **N/A** | No replica set or traffic controller. |
| Rollback to an earlier build | **Have** | Deployments tab; env values restored with the release. |
| Database restore during rollback | **N/A** | A rollback never touches database data. A one-click database is restored from its own dumps instead. |
| Restart an app | **Have** | `egg projects restart`, MCP `restart_service`. |
| Deploy hook / webhook to restart or update from CI | **Have** | Deploy hooks (hash stored, URL shown once). |
| Deployment comparison | **Egg+** | `deployment-compare.tsx`. |
| Preflight before upload | **Egg+** | `deploy/container-probe.ts` checks tools, disk, memory cap. |
| Adopt a running app without clashing | **Egg+** | `adoption.ts`, `adoption-import.ts` (API only, no screen). |

## 2. Run and configure

| Orchard feature | Egg | Evidence and notes |
| --- | --- | --- |
| Replicas, scaling | **N/A** | One service per container. |
| CPU and memory per app | **Have** | `project_resource_limits`, enforced in the deploy pipeline (`7d59a94e`). |
| Resource suggestions from measured use | **Have** | `server/usage-advisor.ts`. |
| GPU and device attach | **N/A** | |
| Stop and start an app | **Have** | Checked against the code on 2026-12-26: Stop keeps the release, address, variables, domains and data, and only Start runs the app again (Settings, `egg ops stop`, the `stop` lifecycle action). |
| Configurable health checks | **Have** | Checked against the code on 2026-12-26: path, request timeout, running check interval, failures before an app counts as down, and the pause and wait for a new release are all project settings, in the API, CLI and project Settings (`healthCheckInput` in `server/projects.ts`). |
| Persistent volumes | **Part** | Compose named volumes and shared project data. No sized volume UI. |
| Environment variables per app | **Have** | `env_vars`, sealed, write-only values; per-environment value beats "Both". |
| Shared variables with named references | **Have** | `shared_env_sets`, `shared_env_vars`; `${NAME}` references expand at deploy time. |
| Secrets (write-only) | **Have** | |
| Pull variables to a local file | **Have** | `egg env pull`. |
| Reference a database or another app's connection details | **Part** | A one-click database linked to an app hands it `DATABASE_URL` or `REDIS_URL` at each production deploy, and container apps join its network. Another app on the same server is referenced with `${project:<id>}` in an env value, which becomes that app's `127.0.0.1:<port>` at production deploy. Only a native app can use it, because a container cannot reach the server's loopback, and such a deploy fails with the reason. Previews get an empty value. The owner must be able to view the other app, and a deploy fails if it is stopped, on another server, or has no live release. Nothing is set automatically per link: the owner writes the reference. [databases.ts](../../web/src/server/databases.ts), [project-references.ts](../../web/src/server/project-references.ts) |
| Extra environments beyond production | **Part** | Production and preview only. No staging environment. |
| Build-only secrets | **Have** | `project_build_secrets`: write-only, sealed, names only in the API. A production Dockerfile build gets them as BuildKit `--secret` (`env=` source, never a build arg or a runtime variable); preview builds get none. Refused clearly when the container has no buildx. Not `build_credentials`, which are upload tokens, and not build args, which go through `--build-arg` and so can stay in image history. [build-secrets.ts](../../web/src/server/build-secrets.ts), [api-v1-build-secrets.ts](../../web/src/server/api-v1-build-secrets.ts) |
| Cron and on-demand multi-step jobs | **Have** | `scheduled_jobs`, `scheduled_job_runs`; systemd timers, ordered steps, IANA time zones, run now, pause. |
| Generated HTTPS URL, custom domains, DNS check | **Part** | Records domains and checks DNS and the app. Certificates come from Nest or the host's own proxy. Egg does not issue them. |
| Domain ownership proof | **Have** | TXT `domain-verification=` or CNAME check (`server/domains.ts`). |
| Redirect a domain | **Have** | Checked against the code on 2026-12-26: `server/domain-redirect.ts`. |
| Wildcard certificates | **N/A** | |
| Protect an app (sign-in, password) | **Gap** | Checked against the code on 2026-12-26: `server/access-protection.ts` can store a mode, but nothing checks a visitor. The project card says so and only offers to remove an old setting. |
| Private apps over Tailscale | **Gap** | No integration. |
| Raw TCP/UDP ports | **N/A** | |
| Internal service addresses between apps | **Part** | Compose services share a network. Across projects, a native app can take another app's address on the same server with `${project:<id>}` (see the row above). Container apps cannot reach it yet, and there is no private DNS name. |
| Webhook to update an app | **Have** | |
| Open a shell in the running app | **Have** | Terminal, behind a container permission switch and a recent sign-in. |
| File manager on the container | **Egg+** | Browse, edit, upload, download (also behind a switch). |

## 3. Databases

Orchard manages Postgres: create, size, users, backups with point-in-time restore, checkpoints, forks, upgrades, high availability, read replicas, pooler, extensions, parameters, monitoring, protection, storage growth, public access, database dumps. Egg now has the small, honest version of two of these, on a target that can run Docker Compose.

| Orchard feature | Egg | Evidence and notes |
| --- | --- | --- |
| Create a database | **Part** | One-click Postgres 17 or 16, or Redis 7.4: a generated password sealed like other secrets, a named volume, a port on 127.0.0.1 only, and a linked app that gets the URL without retyping it. One container per database, with no sizing, users or extensions. [databases.ts](../../web/src/server/databases.ts), [database-scripts.ts](../../web/src/server/deploy/database-scripts.ts) |
| Backups and database dumps | **Part** | Daily dumps by a systemd timer on the target, each read back before it counts, the newest N kept. Restore takes a safety dump first. No point-in-time restore. The dumps stay on the same server unless off-server copies are on for that database: then each verified dump is also copied to the S3 storage the `BACKUP_S3_*` settings name, through Egg (no storage keys on the target), under that database's own folder. Egg lists the copies, copies on demand and hourly, restores from one (safety dump first), and keeps a dump on the server when its copy fails. Copies are not pruned yet, so the bucket keeps every copy. [database-scripts.ts](../../web/src/server/deploy/database-scripts.ts), [databases.ts](../../web/src/server/databases.ts) |

The other eight (checkpoints, forks, upgrades, high availability and read replicas, the pooler, extensions and parameters, monitoring and storage growth, public access) stay **N/A**. The Databases page says that there is one copy and no failover.

## 4. Observe and secure

| Orchard feature | Egg | Evidence and notes |
| --- | --- | --- |
| Live and past logs, crash output | **Have** | Runtime logs with level filter, time range, download; `crash_events`, `crash_reports`. |
| CPU, memory, disk, restarts, deploy markers | **Have** | `project_samples`, `usage_samples`, `deploy_stage_metrics`. |
| HTTP request analytics (rate, latency, routes) | **Part** | Egg has page-view analytics, web vitals and error groups (opt-in) rather than ingress access logs. |
| Search logs | **Part** | Build log search; runtime log search by level and time. |
| Kubernetes events | **N/A** | |
| Alert rules on metrics | **Have** | `alert_rules`, `alert_events`; down, memory, CPU, disk, deploy results. |
| Notifications: Slack, Discord, email, signed webhook | **Have** | `notification_destinations` kinds `discord`, `slack`, `webhook`, `email`; rules; delivery history and replay. |
| Personal notification settings | **Part** | Per-project routes, and a person can choose alert and deployment events by email for the projects they own (`user_event_emails`, off by default, sent to a verified address through the mail transport; `notification-emails.ts`, API `get_notification_email_prefs` and `set_notification_email_prefs`, CLI `notify email`). Sign-in, invitation and security mail cannot be switched off. No per-person inbox, and no email choice for other kinds. |
| Public status pages | **Have** | Per-project, plus collections (`status_page_collections`). |
| Uptime monitoring | **Have** | `status_probes`. |
| Configuration security findings | **Have** | `config_security_findings`. |
| Image scan findings | **Have** | `image_scan_findings` (after Dockerfile builds). |
| Attack-attempt findings from access logs | **Have** | Checked against the code on 2026-12-26: `GET /projects/{id}/attack-signals`. |
| Tenant isolation (network policy, gVisor, Kata) | **N/A** | A Nest container is one user's machine. |
| Security-report inbox | **Egg+** | `security_reports`, anonymous submission, admin reader. |
| Container permission switches | **Egg+** | Terminal, file changes and leftover removal are off until turned on with a recent sign-in. |

## 5. Teams and identity

| Orchard feature | Egg | Evidence and notes |
| --- | --- | --- |
| Organizations: Owner, Admin, Member, Guest | **Have** | `organizations`, `org_members`; `ORG_ROLES = owner, admin, member, guest` in `db/schema.ts`. Exactly Orchard's four. |
| Project roles: Admin, Member, Viewer | **Skip** | Removed 2026-12-26. A project has one owner; organization owners and admins can manage its projects. |
| Invitations (link and email) | **Have** | `invitations`; `/invite/[token]`; resend. |
| Invite when the instance has no email (copyable link) | **Have** | The link works without SMTP. |
| Transfer project ownership | **Have** | `ownership_transfers`. |
| Move a project to another organization | **Have** | `web/src/server/project-move.ts` and `api-v1-project-move.ts`: preview lists who gains or loses access and returns a digest; confirm applies only a matching digest, and the actor needs the right to leave the source and join the destination. CLI: `egg projects move destinations, preview, confirm`. Tested in `project-move.test.ts`. |
| Audit logs (app, organization, instance) | **Have** | `audit_log`, retention setting, activity feed with filters. |
| Quotas per organization and member | **Part** | Checked against the code on 2026-12-26: Per-member CPU and memory budgets exist. No organization-wide cap. |
| Usage by project and workload | **Have** | Usage rollup and usage advisor. |
| SSO: OIDC or SAML per organization | **Part** | Instance-wide OpenID Connect sign-in exists: `web/src/server/auth/oidc.ts`, `web/src/app/api/auth/oidc/`, configured by `AUTH_OIDC_*` in `web/src/server/config.ts`. It is one provider per instance, not per organization, and SAML is not built. Per-organization SSO and SAML remain gaps. See `docs/selfhost/INDEPENDENCE.md`. |
| Require SSO, domain verification, group mapping | **Gap** | |
| SCIM | **Gap** | |
| Registry credentials shared across projects | **Have** | Organization logins: `org_registry_credentials`, one per registry host, sealed, written and removed by owners and admins only, never returned. A project of the organization pulls with them (Compose images and Dockerfile base-image logins); its own login for the same host wins, and a project moved out of the organization stops using them at its next deploy. API `list_org_registry_credentials`, `set_org_registry_credential`, `delete_org_registry_credential`; CLI `orgs shared-registry`. Account logins (`registry_credentials`) and project logins (`project_registry_credentials`) are unchanged. [registry-credentials.ts](../../web/src/server/registry-credentials.ts) |

## 6. AI and agents

This is Orchard's strongest differentiator after Postgres, and Egg is closer than expected.

| Orchard feature | Egg | Evidence and notes |
| --- | --- | --- |
| Hosted MCP server (OAuth or token) | **Have** | `/api/mcp`, OAuth 2.1 authorization server (`/api/oauth/*`, `.well-known/oauth-authorization-server`, protected-resource metadata), refresh tokens, consent screen at `/oauth/consent`, dynamic client registration. |
| Number of tools | **Egg+** | 229 tools in `server/mcp-toolsets.ts` against about 215 in Orchard's reference. |
| Toolsets (choose groups) | **Have** | 15: core, deployments, logs, env, projects, domains, hooks, jobs, notifications, alerts, servers, analytics, activity, terminal, files. `?toolsets=a,b`. |
| Access levels: everything, no shell, read only | **Have** | `?scope=read` and `?scope=deploy`; token scopes. "No shell" is the absence of the `terminal` and `files` toolsets. |
| Server re-checks every call | **Have** | Documented in `mcp-toolsets.ts`. |
| Compact "code mode" endpoint (3 tools for the whole API) | **Have** | `/api/mcp/compact`, `server/mcp-compact.ts`. |
| `agent-spec.json` and `openapi.json` | **Have** | `/api/v1/agent-spec.json`, `/api/v1/openapi.json`. |
| `x-destructive` and `x-sensitive` flags in the spec | **Have** | Built: `web/src/server/api-v1-flags.ts` adds both flags to the OpenAPI document and the agent spec, and MCP uses them for `destructiveHint` and the `call_api` confirm step. Unit-tested against the real operation list. |
| `orchard api search/describe` in the CLI | **Have** | `egg api search <words>` and `egg api describe <operation-id>` (`scripts/egg-cli-groups/use-claude-api.mjs`) read the served `/api/v1/openapi.json`. Differences: no `--refresh`, no `--limit` (25 shown; `--json` gives all), and describe takes an operation id, not a method and path. Tested in `egg-cli-use-claude-api.test.ts`. |
| Long-poll "did the deploy work" (`rollout?wait=1`) | **Have** | `GET /deployments/:id/rollout?wait=1` waits for a result (`web/src/server/api-v1-rollout.ts`, test "waits with wait=1"). The earlier "Gap" here was wrong. |
| `Idempotency-Key` on creates, rebuilds, rollbacks | **Have** | `server/api-idempotency.ts`, `idempotency_keys`, MCP idempotency. |
| Docs for agents: `.md` URLs, `llms.txt`, `llms-full.txt` | **Have** | `/llms.txt`, `/llms-full.txt`, `/llms/[section]`, `/docs-md/[slug]`, `/.well-known/llms.txt`, `docs/for-agents`. |
| "Copy as Markdown", "Open in Claude/ChatGPT" on every page | **Have** | `copy-markdown.tsx`, `copy-prompt.tsx`, `agent-panel.tsx`. |
| Agent setup page for Claude Code, Codex, Cursor, VS Code | **Have** | `/docs/for-agents` and `docs/mcp-setup.md` give steps for Claude Code, Codex, Cursor and VS Code. The formats were checked against published documentation on 2026-12-26, not by connecting each client. |
| `orchard claude` (install the agent integration) | **Have** | `egg claude` in `use-claude-api.mjs`. |
| Greenhouse: coding agents on cloud machines, per-session worktrees, SSH editors, previews, PRs | **Gap** | Egg's `greenhouse` graft is a workspace and notes board (`graft_greenhouse_workspaces`, `graft_greenhouse_notes`). It does not run agents. See "What to build next" for a realistic version on a self-hosted target. |
| Start agent sessions from GitHub, Linear, Slack | **Gap** | Depends on Greenhouse. |
| Agents act as the user with the same roles | **Have** | MCP principal is the token or OAuth grant owner. |

## 7. Interfaces and extensions

| Orchard feature | Egg | Evidence and notes |
| --- | --- | --- |
| Web dashboard | **Have** | |
| Command palette (search and actions, `Ctrl+K`) | **Have** | Checked against the code on 2026-12-26: `find-palette.tsx` searches, navigates and runs actions: New project, Connect a server, Invite a teammate (opens Organizations, where invitations are sent), View logs, Open docs and the light or dark theme switch (`components/find-actions.ts`). |
| CLI covering the whole API | **Have** | `egg` with groups mirroring Orchard's (accounts, projects, services, deploy, domains, env, jobs, orgs, members, alerts, notify, github, observe, pods, ssh-identity). Ratcheted against the Orchard CLI checklist. |
| Terminal dashboard (`orchard ui`) | **Part** | `egg ui` exists in the CLI. Coverage of its screens is not verified. |
| Multiple instances and contexts | **Have** | `egg use`, `~/.egg/context.json`. |
| JSON output and stable exit codes | **Have** | |
| Shell completion | **Have** | Checked against the code on 2026-12-26: `egg completion bash`, `zsh` or `powershell` (`scripts/egg-cli-groups/completion.mjs`) is built from the whole command table, so every command and option completes. No fish script. |
| Terraform and OpenTofu provider | **Gap** | The API and OpenAPI document are enough to generate one. Orchard's own provider is not on the public registry either. |
| Grafts (extensions) | **Part** | `graft_installations`, `server/grafts/registry.ts`: three first-party grafts (announcements, forum, greenhouse) compiled in and switched on or off. No third-party install, signing or trust policy. A deliberate safety choice. |
| The Grove (forum) | **Have** | `/grafts/forum`, threads, replies, votes. |
| Announcements | **Have** | `/grafts/announcements`, per-person dismissal. Also an instance `announcement` flag. |
| What's new sheet | **Have** | Checked against the code on 2026-12-26: `components/whats-new.tsx`. |

## 8. Your account

| Orchard feature | Egg | Evidence and notes |
| --- | --- | --- |
| Sign-in methods: email code, passkey, identity provider, password, one-time link | **Have** | Checked against the code on 2026-12-26: Hack Club, OpenID Connect, password accounts, email codes, passkeys (`server/auth/passkey.ts`) and a single-use sign-in link an operator prints with `pnpm run admin -- login-link` (`docs/selfhost/INDEPENDENCE.md`). A person cannot email themselves a link. |
| Passkeys (WebAuthn) | **Have** | Checked against the code on 2026-12-26: `server/auth/passkey.ts`. |
| Device and session list, sign out one or all | **Have** | `/api/account/sessions`; sign out others. |
| API tokens: scopes, expiry, project scoping, rename, revoke | **Have** | `api_tokens` with scopes and `project_ids`. |
| SSH identities (add, import from GitHub, rotate) | **Have** | `/keys` page, `ssh_keys`, rotate. |
| Profile: name, username, photo | **Part** | Display name and a pixel avatar; no photo upload, no username. |
| Theme, saved themes, import and export | **Have** | `user_themes`, light and dark presets, accent. |
| Typeface (Hyperlegible, Dyslexic), text size, contrast, transparency | **Have** | Checked against the code on 2026-12-26: `components/display-settings.tsx`. |
| Log timestamp preferences | **Have** | Checked against the code on 2026-12-26: `components/display-settings.tsx`. |
| Plain-text email preference | **Gap** | |
| Early access list | **Gap** | |

## 9. Self-hosting and operations

This is where the two products differ most, and where the user asked for the largest improvement. Orchard is a platform you install on a host. Egg is an app you deploy yourself.

| Orchard feature | Egg | Evidence and notes |
| --- | --- | --- |
| One-command installer for a Linux host | **Part** | `deploy/install.sh` writes `.env`, runs Compose and waits for health, with `--dry-run`. Tested only by dry run and a stub Docker; it has not run on a real host. |
| Helm chart for an existing cluster | **N/A** | |
| Try it on a laptop | **Have** | `pnpm quickstart`, local mode. |
| Installer modes: public, tunnel, lan | **Gap** | Egg has "try without a domain" docs only. |
| Claim the instance (first admin) | **Have** | Setup token (`SETUP_TOKEN`, or derived from `APP_SECRET` and printed at start-up), claimed at `/setup`: `web/src/server/setup-claim.ts`, `web/src/app/(app)/setup/page.tsx`, `web/src/app/api/setup/claim/route.ts`. Refused when `SECURITY_REPORT_ADMIN_ID` is set or an administrator exists. |
| Signup modes: open, invite only, closed | **Have** | Checked against the code on 2026-12-26: `SIGNUP_MODE=open`, `invite_only` or `closed`, and the `signups_enabled` admin switch, enforced by `web/src/server/instance-flags.ts`. An unclaimed instance always allows an account. |
| Instance identity: Hack Club, generic OIDC, none | **Have** | Hack Club (`HACKCLUB_*`), any OpenID Connect provider (`AUTH_OIDC_*`), password accounts (`PASSWORD_ACCOUNTS`) or the local owner (`LOCAL_MODE`), chosen in `web/src/server/config.ts` (`signInMethods()`). See `docs/selfhost/INDEPENDENCE.md`. |
| Email (SMTP) for invitations and sign-in codes | **Have** | Checked against the code on 2026-12-26: the SMTP server saved with `PUT /api/v1/smtp` sends sign-in codes, alerts and, when no `EMAIL_WEBHOOK_URL` is set, organisation invitations (`server/invitations.ts`). Tested with a stubbed transport, not a real mail server. No settings page for SMTP. |
| Set-up checklist on the admin overview | **Have** | Checked against the code on 2026-12-26: `server/setup-checklist.ts`. |
| `orchard doctor` (20 checks) | **Have** | Checked against the code on 2026-12-26: `pnpm run doctor` (`web/scripts/doctor-checks.mjs`) also checks secret strength, sign-up mode, plain-http cookie safety, session settings, setup token, backup settings and the age of the latest backup. It does not read Docker Compose settings. |
| Upgrades with a script | **Have** | `deploy/upgrade.sh`. |
| Backup script | **Have** | `deploy/backup.sh` (sqlite3 `.backup`, or copy from the container). |
| Backup restore check | **Part** | `web/scripts/verify-backup.mjs` (`pnpm verify-backup <file>`) checks integrity, migrations and that `APP_SECRET` can unseal a stored value. It does not restore into a running app, and it has not been run on a real production backup. |
| Off-server backups (S3) | **Have** | With `BACKUP_S3_*` set, each new backup is uploaded to S3-compatible storage: by `deploy/backup.sh` after the local copy (`web/scripts/backup-s3.mjs put`), and by Egg's own scheduled or "Back up now" backup (`web/src/server/backups.ts`). Requests are signed with SigV4 in `web/scripts/s3-lib.mjs` (no SDK; https except localhost). `backup-s3.mjs list` and `get` fetch a copy back for a restore. Only the database file is sent, never `APP_SECRET`. Not yet run against a real bucket. [Copies in S3 storage](../selfhost/README.md#copies-in-s3-storage) |
| Instance admin area (users, admins, flags, grafts) | **Have** | `/admin`, `/admin/users`, `/admin/grafts`, `instance_flags`. |
| Instance settings in the database, env wins | **Part** | `instance_settings`, `instance_flags`, `smtp_settings`. No single configuration page with "Set by the environment" markers. |
| Host commands (`orchardctl login`, `password set`, `config`) | **Part** | Checked against the code on 2026-12-26: `scripts/egg-admin.mjs` sets passwords and makes login links. No config command. |
| Anonymous telemetry, off by default, fully documented | **Have, by absence** | Egg sends none. It should say so on a page (Orchard's page is the model). |
| List of every outbound connection | **Have** | Checked against the code on 2026-12-26: `docs/selfhost/OUTBOUND-CONNECTIONS.md`. |
| Bot protection (Turnstile) | **Have** | Checked against the code on 2026-12-26: Optional Turnstile on sign-up and email-code requests. Not tried with real keys. |
| Production checklist | **Have** | Checked against the code on 2026-12-26: `docs/selfhost/PRODUCTION.md`. |
| Small-server guidance | **Gap** | |
| Licenses page | **Gap** | |
| Known limitations page | **Have** | `docs/selfhost/KNOWN-LIMITATIONS.md` collects them from the self-host guides, linked from the self-hosting README. |
| Kubernetes nodes, pools, taints, CNI, ingress, storage classes, registries | **N/A** | |
| Wildcard certificates, Cloudflare Tunnel | **N/A** | Egg's proxy is Caddy, which handles certificates itself. |
| Image scanning setup (Harbor, Trivy) | **N/A** | |
| Scale the control plane, Redis, replicas | **N/A** | One process, SQLite. |

## 10. What Egg has that Orchard does not

- **Nest-native deployment.** Systemd units on a container the user already owns, no cluster, no installer. This is the product.
- **A file manager and a terminal on the container**, behind explicit permission switches.
- **Adoption of running apps**, with refusal rules, and an import path.
- **Page analytics, web vitals and error grouping**, opt-in.
- **A security-report inbox** for the instance.
- **Projects trash** with recovery.
- **Host key pinning** (trust on first use) and a per-server capability probe.
- **A public Nest status page.**
- **A pixel identity** and a themeable UI.

## 11. What to build next, ranked

1. **Sign-in that does not need Hack Club.** Built: generic OIDC (`web/src/server/auth/oidc.ts`), password accounts (`web/src/app/api/auth/register/route.ts`), first-admin claim (`web/src/server/setup-claim.ts`), `SIGNUP_MODE`, and fresh sign-in per account type (`web/src/app/api/auth/reauth/route.ts`). See `docs/selfhost/INDEPENDENCE.md`. Still open: per-organization SSO and SAML, invite-only signup, and the email-code, passkey and one-time-link sign-in methods.
2. **Deploy targets that are not Nest**: labels, the Domains rules and the connect flow should stop saying `hackclub.app` when the host is something else.
3. ~~`rollout?wait=1` and `x-destructive` / `x-sensitive` flags~~ Done: both exist.
4. **Real-container validation** (`docs/nest-test-checklist.md`), and a second validation on a plain Debian or Ubuntu VPS.
5. **Dashboard screens** for the import, reconcile and recovery APIs that already exist.
6. **Host installer**: `deploy/install.sh` exists (dry-run tested only). Still open: run it on a real host, and a `curl | sh` entry point.
7. **Backup restore check**: `verify-backup` exists. Still open: restoring into a running app, and off-server backups.
8. **Protect an app** (password gate) for targets that run Caddy.
9. **Greenhouse that runs agents**, on a self-hosted target only: a machine is a user on the target, a session is a git worktree, the agent runs over SSH. Large, and only after 1 and 2.
10. **Passkeys** (needs a WebAuthn library; email codes are done), third-party grafts, Terraform provider, Bitbucket.

## Corrections to earlier documents

These were found while writing this file and have been fixed in the files named.

- `orchard-feature-checklist.md` row "Organizations and project roles" said **Missing**. Egg has organizations, four organization roles, invitations and ownership transfer (`server/organizations.ts`). Per-project roles were removed again on 2026-12-26.
- The same file's rows "Grafts and extensions" and "Greenhouse agent workspaces" said Egg has no graft loader. Egg has a compiled-in graft registry with three first-party grafts. Greenhouse in Egg is a notes board and does not run agents.
- `08-roadmap-status.md` (the 2026-12-14 update) listed "organizations and project roles" as a real gap. It is not.
- Row "Move a project to another organization" said **Part** with no move flow. The flow exists (`project-move.ts`, API and CLI) and is now **Have**. Corrected 2026-12-26.
- Row "`orchard api search/describe` in the CLI" said **Part** and "not confirmed". `egg api search` and `egg api describe` exist and are now **Have**, with the flag differences named in the row. Corrected 2026-12-26.
- Rows for the command palette, doctor, shell completion, health check timing, stop and start, templates, app protection, sign-in methods, signup modes and SMTP were out of date or incomplete. Each now says what the code does; app protection moved from **Part** to **Gap**. The scoreboard was recounted from the tables. Corrected 2026-12-26.
- `server/project-roles.ts` still says collaboration "has been removed" (not re-checked in this pass). `selfhost/README.md` said each shared instance is "Hack Club only"; that sentence is corrected now, and the README points to `docs/selfhost/INDEPENDENCE.md` for the other sign-in methods.
