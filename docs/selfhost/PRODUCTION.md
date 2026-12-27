# Run Egg for other people

This checklist is for a shared instance on your own server, where other people sign in and deploy. It uses Docker Compose with Caddy (setup B and C in the [self-hosting guide](README.md)). Work through the steps in order. Each step says what to set, how to check it, and what goes wrong if you skip it.

Read [FINISHING-SETUP.md](FINISHING-SETUP.md) for the first-boot list. Keep [TROUBLESHOOTING.md](TROUBLESHOOTING.md) open for the error messages. For the hosts Egg contacts, see [OUTBOUND-CONNECTIONS.md](OUTBOUND-CONNECTIONS.md).

Commands below run from the repository root, next to `compose.yaml`, unless a step says otherwise.

## Before you start

Follow [the setup B steps](README.md#steps): copy `deploy/.env.example` to `.env`, and create the `EGG_DATA_DIR` folder owned by uid 1000. Compose refuses to run without `EGG_DATA_DIR` and `APP_HOST`.

In `.env`, delete a line you do not want rather than leaving it blank. A blank line is harmless for most settings, but Egg refuses a blank `APP_URL`, `TRUST_PROXY` or other on/off setting, `NEST_PORT`, `LOCAL_MODE_SECRET`, `EMAIL_WEBHOOK_URL` and `SECURITY_EVENT_WEBHOOK_URL`.

## Checklist

1. [ ] [Set a strong APP_SECRET](#1-set-a-strong-app_secret)
2. [ ] [Back up the secrets apart from the database](#2-back-up-the-secrets-apart-from-the-database)
3. [ ] [Use HTTPS and set APP_URL](#3-use-https-and-set-app_url)
4. [ ] [Set TRUST_PROXY=1 only behind your own proxy](#4-set-trust_proxy1-only-behind-your-own-proxy)
5. [ ] [Choose a sign-in method](#5-choose-a-sign-in-method)
6. [ ] [Claim the instance](#6-claim-the-instance)
7. [ ] [Close sign-up with SIGNUP_MODE=closed](#7-close-sign-up-with-signup_modeclosed)
8. [ ] [Check the administrator list](#8-check-the-administrator-list)
9. [ ] [Set up email and security events, if you need them](#9-set-up-email-and-security-events-if-you-need-them)
10. [ ] [Back up the database](#10-back-up-the-database)
11. [ ] [Test a restore on a spare instance](#11-test-a-restore-on-a-spare-instance)
12. [ ] [Upgrade with deploy/upgrade.sh](#12-upgrade-with-deployupgradesh)
13. [ ] [Check the instance health](#13-check-the-instance-health)
14. [ ] [Read the known limits](#14-known-limits)

## Steps

### 1. Set a strong APP_SECRET

- **Set.** In `.env` next to `compose.yaml`, set `APP_SECRET` to at least 32 random characters. Make one with `openssl rand -base64 32`. That command gives 44 characters.
- **Check.** Start the stack with `docker compose up -d`, then run `docker compose ps`. The `app` service should become healthy. If the value is missing or too short, the web process stays up but its health check fails, so `worker` and `caddy` do not start. `docker compose logs app` shows `Invalid environment configuration:` and names `APP_SECRET`.
- **If you skip it.** Egg stores SSH keys and environment values sealed with this secret. Changing the value later makes every stored key and environment value unreadable.

### 2. Back up the secrets apart from the database

- **Set.** Keep copies of `APP_SECRET`, `LOCAL_MODE_SECRET` (if you use local mode) and the GitHub App private key (if you use the App). Keep them somewhere other than the database backups.
- **Check.** Open the copy and confirm the values match the ones in `.env`. Confirm the copy is not in the same folder or account as `backups/`.
- **If you skip it.** The database holds the sealed SSH keys, and `APP_SECRET` is the only way to open them. A database backup on its own cannot be restored into a working instance. The [self-hosting guide](README.md#backups) says the same.

### 3. Use HTTPS and set APP_URL

- **Set.** In `.env`, set `APP_URL=https://<your name>` and `APP_HOST=<your name>` (the same name without `https://`). Point the DNS record for that name at the server. Open ports 80 and 443 in the firewall and at your provider. Do not open the app port.
- **Check.** Open `https://<your name>/login` in a browser. The page loads with a valid certificate. Run `docker compose ps`. Only the `caddy` service should publish ports. The `app` service uses `expose` only, so it is reachable only inside the Compose network.
- **If you skip it.** Caddy cannot get a certificate until the DNS record points at the server (see `deploy/Caddyfile`). If `APP_URL` does not match the address in the browser, sign-in redirects and writes fail. Sessions use a cookie with the `Secure` flag in a production build, so a plain `http://` address does not keep people signed in. If the app port is reachable directly, a visitor can skip the proxy.

### 4. Set TRUST_PROXY=1 only behind your own proxy

- **Set.** `deploy/.env.example` sets `TRUST_PROXY=1`, because every request reaches Egg through Caddy, and Caddy replaces the `X-Forwarded-For` header. Keep it at `0` on a computer with no proxy in front of Egg.
- **Check.** Step 3 is true: the app is reachable only through Caddy. With `TRUST_PROXY=1`, Egg uses the address that Caddy sets.
- **If you skip it.** With `TRUST_PROXY=1` and no proxy, anyone can send their own `X-Forwarded-For` header and choose the address that the limits count. With `TRUST_PROXY=0` behind a proxy, Egg has no visitor address, so limits that count by address put visitors in a shared bucket.

### 5. Choose a sign-in method

- **Set.** Read [INDEPENDENCE.md](INDEPENDENCE.md) and choose one or more sign-in methods: an OpenID Connect provider, password accounts, email codes or Hack Club. Local mode is for one owner and cannot be combined with the others: Egg refuses that mix. If you use OpenID Connect, set `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID` and `AUTH_OIDC_CLIENT_SECRET` together, or none of them. For a provider, `AUTH_OIDC_ALLOWED_DOMAINS` limits who can sign in by email domain.
- **Check.** Restart the stack with `docker compose up -d`. The login page shows the sign-in method you chose.
- **If you skip it.** With no method, nobody can sign in. With Hack Club and sign-up open, anyone with a Hack Club account who can reach the site can create an account ([self-hosting guide](README.md#more-than-one-person)).

### Session policy

By default, sign-ins last 30 days. Set `SESSION_MAX_DAYS` to an integer from 1 to 90 to change the absolute lifetime for new sessions; blank keeps the default. Optionally set `SESSION_IDLE_HOURS` from 1 to 2160 to expire unused sessions, and `SESSION_MAX_PER_USER` from 1 to 100 to trim the oldest sessions when an account signs in on too many browsers. Blank optional values leave idle expiry off and the session count unlimited. Run `docker compose up -d` to apply these settings. Egg refuses a value outside its range.

### 6. Claim the instance

- **Set.** Nothing new. While the instance has no administrator, the server log prints a setup token and the address `<APP_URL>/setup` at start-up. Find the token with `docker compose logs app`. If you set `SETUP_TOKEN` (16 characters or more), that value is the token instead.
- **Check.** Sign in once with your account. Open `<APP_URL>/setup`, enter the token, and submit. After the claim, the same page refuses the token. The claim is refused when `SECURITY_REPORT_ADMIN_ID` is set.
- **If you skip it.** An instance with no administrator has nobody who can change its settings or read the administrator area. When `SETUP_TOKEN` is not set, the token comes from `APP_SECRET`. Anyone who can read the log or `APP_SECRET` has it. Claim the instance before you tell other people the address.

### 7. Close sign-up with SIGNUP_MODE=closed

- **Set.** In `.env`, set `SIGNUP_MODE=closed`, or `invite_only` if people should join with an invitation. Then run `docker compose up -d` to apply the change. Doing this before step 6 also works: an instance with no administrator and no users still admits one first account. Only one, so claim the instance with it.
- **Check.** Sign in as yourself. Your existing account still works. A new person cannot create an account with any sign-in method. If you have a second test identity, use it to confirm this.
- **If you skip it.** With sign-up open, anyone who can reach an enabled sign-in method can create an account. The administrator setting `signups_enabled` also closes sign-up, but it is set in the app (Instance administration, then Sign-ups and mail), not in `.env` ([INDEPENDENCE.md](INDEPENDENCE.md#signup-modes)).

### 8. Check the administrator list

- **Set.** Nothing new.
- **Check.** Open `/admin`. The Administrators section shows the configured administrator, if `SECURITY_REPORT_ADMIN_ID` is set, and the administrators granted in the app. Every name should be a person you know. You can remove a granted administrator from this list. The configured one cannot be removed there. If nobody can sign in to repair the list, use the host recovery commands in [INDEPENDENCE.md](INDEPENDENCE.md#recover-access-from-the-host).
- **If you skip it.** An administrator you do not know can change instance settings and read the private security report inbox. To use `SECURITY_REPORT_ADMIN_ID` instead of the claim, take the id from `/api/me` while signed in. The public report form accepts reports only when that variable is set.

### 9. Set up email and security events, if you need them

- **Set.** Both are optional. `EMAIL_WEBHOOK_URL` receives organisation invitation emails and, if email-code sign-in is on, the codes. Invitations, email-code sign-in and email notification destinations use SMTP instead when the webhook URL is not set. There is no settings page for SMTP: an instance administrator saves it with `PUT /api/v1/smtp`. For best-effort sign-in and account events, set `SECURITY_EVENT_WEBHOOK_URL`. Use public `https` destinations. Set `EMAIL_WEBHOOK_SECRET` (mail) and a different `SECURITY_EVENT_WEBHOOK_SECRET` (events), each at least 16 characters, to sign the requests.
- **Check.** Create an organisation invitation and confirm the mail receiver gets its JSON POST. Sign in, then check the event receiver for `signin.succeeded`. Confirm it rejects a stale or invalid signature. Event delivery has a 5-second timeout and does not delay the app request.
- **If you skip it.** Email and security event delivery remain off. A failed delivery is dropped, not retried; without a mail webhook, Egg shows an invitation link once. Requests without a secret are unsigned. Payload fields are in [Outbound connections](OUTBOUND-CONNECTIONS.md), and the [self-hosting guide](README.md#settings-one-by-one) has a short Node receiver.

### 10. Back up the database

- **Set.** Run `sh deploy/backup.sh` from the repository root while the stack runs. It makes a consistent SQLite copy, compresses it into `backups/`, sets the folder to mode 700 and keeps the newest 14. To let Egg's worker do it instead of cron, set `BACKUP_SCHEDULE_HOURS=24` (or another whole number from 1 to 168) in `.env` and run `docker compose up -d`. The worker writes to `BACKUP_DIR`, by default `/data/backups` in the container, which is `backups/` inside your `EGG_DATA_DIR`.
- **Script settings.** `deploy/backup.sh` reads `BACKUP_DIR`, `BACKUP_KEEP`, `BACKUP_VERIFY`, `BACKUP_REMOTE_HOOK` and `BACKUP_RCLONE_REMOTE` from the shell that runs it, not from `.env`. Set them on the cron line.
- **Inspect, run or check.** An instance administrator can open Administration, Backups to see recent runs, start a backup and check that one can be restored. The API is `GET /api/admin/backups`, `POST /api/admin/backups` and `POST /api/admin/backups/<id>/check`. Egg returns names and status; the backup files remain on disk.
- **Send it off-server.** The simplest way is [S3 storage](README.md#copies-in-s3-storage): set `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET` and the two keys in `.env`, and both the worker and `deploy/backup.sh` copy each new backup there. Otherwise, for the script, set `BACKUP_RCLONE_REMOTE=encrypted:egg-backups` to use rclone directly, or `BACKUP_REMOTE_HOOK=/path/to/executable-script`. The hook receives the new file path as its only argument. Example hooks are in `deploy/backup-hooks/`. These examples do not work from the worker under Compose: the image has neither rclone nor an SSH client, and does not contain `deploy/`.
- **Check.** Confirm a non-empty new file appears and that the remote copy is present. If a remote hook fails, Egg records the failure and keeps the local file. Encrypt the remote in transit and at rest.
- **If you skip it.** A lost disk can lose every project, server and deployment record. The backup covers the database only, not `.env`, releases or deployed `shared/` folders ([self-hosting guide](README.md#backups)).

### 11. Test a restore on a spare instance

A restore replaces the database Egg uses. Test it on a spare self-hosted instance before relying on the procedure.

- **Set.** Use a spare server copy with the `.env` and `APP_SECRET` that belong with the backup. Stop the app and worker first: `docker compose stop app worker`. The helper refuses while either container is running.
- **Prepare the check.** When Node.js is on the machine, the helper verifies the backup first. That needs `pnpm install` in `web/`; without it, verification fails and the restore stops. `--skip-verify` is an explicit override. This pre-check does not test `APP_SECRET`; see [Check a backup](README.md#check-a-backup) for that.
- **Database path.** If `DATABASE_URL` is not the default, set `EGG_DB` to that same database file for backup and restore.
- **Preview.** Run `sh deploy/restore.sh backups/egg-<time>.db.gz --dry-run`. Backups made by the worker are under your `EGG_DATA_DIR`, in `backups/`.
- **Restore.** Run `sh deploy/restore.sh backups/egg-<time>.db.gz` as a user who can write the data folder. It moves the old database to `egg.db.before-restore-<UTC>`, keeps any old `-wal`, `-shm` and `-journal` files next to it and installs the backup.
- **Fix the owner.** The restored file belongs to whoever ran the helper and only that user can read it. If that was not uid 1000, run `sudo chown 1000:1000 /srv/egg/data/egg.db` (use your own `EGG_DATA_DIR`).
- **Check.** Run `docker compose up -d`, open the Egg address, sign in, and confirm the projects and servers you expect appear.

### 12. Upgrade with deploy/upgrade.sh

- **Set.** Nothing new. Read what changed before you upgrade. Run `sh deploy/upgrade.sh` from the repository root. The app container must be running. The script does these steps in order:
  1. Backs up the database. It stops if it cannot back up.
  2. Runs `git pull --ff-only` if the folder is a git checkout. Otherwise, put the new files there yourself.
  3. Runs `docker compose build`.
  4. Runs `docker compose up -d --remove-orphans`, then prints the status.
- **Check.** Run `docker compose ps`. The `app` and `worker` services should show as running. Run `docker compose logs -f app worker` and look for migration errors. Open the login page.
- **If you skip it.** You lose the backup taken before the database changes. Database changes apply when the new version starts, and going back to an older version after that is not supported. The script's comments say to check out the old version and restore the backup taken before the upgrade. For migration errors, see [TROUBLESHOOTING](TROUBLESHOOTING.md#6-database-migration-failures).

### 13. Check the instance health

- **Set.** Nothing new.
- **Check.** Sign in as an administrator and open `/admin`. The instance health report covers sign-in methods, sign-up policy, the public URL, the proxy setting, `APP_SECRET` length, the worker, database migrations, mail, backups, local mode and development login. It never shows secret values. It does not contact your OpenID Connect provider or your deploy targets. An idle worker writes no heartbeat, so a worker warning on a quiet instance can be normal.
- **About the doctor.** `pnpm run doctor` checks a copy of Egg that runs directly on a computer. It reads `web/.env.local`, not the `.env` that Compose uses, so it is not a check for this setup.
- **If you skip it.** A missing backup schedule, open sign-up or an unapplied migration can go unnoticed.

### 14. Known limits

- **Deploy targets.** Egg was built for Hack Club Nest. Other Linux servers are not tested. Some screens use Nest wording, and the Domains page only knows Nest's DNS rules, so on your own server its DNS check will not pass ([self-hosting guide](README.md#what-is-nest-specific), [INDEPENDENCE.md](INDEPENDENCE.md#what-egg-still-assumes)).
- **Your own server as a target.** An app listens on a plain `http` port. Egg does not install a web server, a certificate or a firewall rule there. Put your own proxy in front and block the app port.
- **Hack Club wording.** Some pages and in-app guides still refer to Hack Club, even on an instance that does not use it.
- **Not run end to end.** The Docker Compose steps in these guides were written from the files in the repository, not run end to end. Native runtime profiles that use systemd services are not verified on a real Nest container ([self-hosting guide](README.md#what-a-deploy-target-needs)).
- **Doctor under Compose.** `pnpm run doctor` does not read the Compose settings (step 13).
- **Restore.** The helper is a shell script you run on the host. It does not stop the worker or set the file owner for you (step 11). On a machine that has Docker installed but runs Egg without Compose, it refuses to run, because `docker compose ps` fails without a Compose `.env`.
- **Backups.** Backups hold only Egg's database. Releases and `shared/` folders on deploy targets are outside them. Off-server copies from the worker use S3 storage, or a hook you supply that works inside the image (step 10).
- **Rate limits.** Sign-in, sign-up, setup-claim and administrator login-link attempts are counted in the database, so those limits survive restarts. If that database write fails, only the in-memory count applies. Other limits are held in memory and clear on restart. Stock Caddy cannot rate-limit. Set request limits at your firewall or provider for `/api/webhooks/github`, `/api/hooks/push/<token>` and `/api/security-reports` ([self-hosting guide](README.md#limits-and-request-handling)).
- **SMTP.** It is set through the API only (step 9). With a username set, the server needs TLS: the secure option or STARTTLS. Without either, sending fails, which also stops email sign-in codes ([Outbound connections](OUTBOUND-CONNECTIONS.md)).
- **Who can use the instance.** Anyone who can sign in can connect their own servers. Your Egg machine then clones and packs their repositories ([self-hosting guide](README.md#security-notes)).
- **Content policy.** The `script-src` rule still allows inline scripts. A per-request nonce is not in place.
- **Failed webhooks.** GitHub does not resend a failed delivery by itself. Redeliver from the App's recent deliveries list ([TROUBLESHOOTING](TROUBLESHOOTING.md#9-webhook-delivery-failures)).

### Metrics

Set `METRICS_TOKEN` in `.env` to a random value of at least 24 characters, then run `docker compose up -d` to apply it. Leave it blank to keep `/api/metrics` disabled. The endpoint accepts only `Authorization: Bearer <token>`; it does not accept a query-string token. It is rate limited to 120 requests per minute per client address (when `TRUST_PROXY=1` is correctly set behind Caddy).

Add this scrape job to Prometheus and put only the token value in the credentials file:

```yaml
scrape_configs:
  - job_name: egg
    scheme: https
    metrics_path: /api/metrics
    scrape_interval: 15s
    static_configs:
      - targets: ["egg.example.com"]
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/secrets/egg-metrics-token
```

The endpoint exposes `egg_users_total`, `egg_servers_total{status}`, `egg_projects_total`, `egg_deployments_total{status}`, `egg_deployments_queued_oldest_age_seconds`, `egg_worker_last_heartbeat_age_seconds`, `egg_sessions_active`, `egg_database_size_bytes`, and `egg_scrape_errors_total`. The worker age is derived from the newest renewal timestamp among running deployment job leases and is omitted when no deployment job is running. The database size metric is omitted if SQLite cannot report its page counts. There is no stored last-monitor-pass timestamp or persistent failed-sign-in audit count to export.

Metrics contain aggregate counts and status labels only. They do not include user ids, email addresses, server hostnames, project names, paths, or the bearer token.

### Audit exports for compliance records

An instance administrator can download the audit log as CSV or NDJSON and filter it by date and action. The export streams in pages, stops at 100,000 rows with a truncation marker, and removes detail fields whose names suggest tokens, secrets, passwords or keys. Audit entries are kept for 180 days.

### Your data

Each signed-in user can download a versioned JSON copy from Account after a fresh sign-in. It includes their Egg profile and records, but omits secret values, keys, credential hashes and full notification URLs. Account has two ways to leave. **Delete account** removes the user's Egg records, and apps already running on their server keep running without Egg managing them. **Clean up and delete account** first removes the services and releases Egg manages ([self-hosting guide](README.md#drain-and-clean-up-egg-managed-deployments)).

## Related

- [Self-hosting guide](README.md)
- [Independence: sign-in without Hack Club](INDEPENDENCE.md)
- [Finishing setup](FINISHING-SETUP.md)
- [Troubleshooting](TROUBLESHOOTING.md)
- [Outbound connections](OUTBOUND-CONNECTIONS.md)
