# Run Egg for other people

This checklist is for a shared instance on your own server, where other people sign in and deploy. It uses Docker Compose with Caddy (setup B and C in the [self-hosting guide](README.md)). Work through the steps in order. Each step says what to set, how to check it, and what goes wrong if you skip it.

Read [FINISHING-SETUP.md](FINISHING-SETUP.md) for the first-boot list. Keep [TROUBLESHOOTING.md](TROUBLESHOOTING.md) open for the error messages. For the hosts Egg contacts, see [OUTBOUND-CONNECTIONS.md](OUTBOUND-CONNECTIONS.md).

Commands below run from the repository root, next to `compose.yaml`, unless a step says otherwise.

## Checklist

1. [ ] [Set a strong APP_SECRET](#1-set-a-strong-app_secret)
2. [ ] [Back up the secrets apart from the database](#2-back-up-the-secrets-apart-from-the-database)
3. [ ] [Use HTTPS and set APP_URL](#3-use-https-and-set-app_url)
4. [ ] [Set TRUST_PROXY=1 only behind your own proxy](#4-set-trust_proxy1-only-behind-your-own-proxy)
5. [ ] [Choose a sign-in method](#5-choose-a-sign-in-method)
6. [ ] [Claim the instance](#6-claim-the-instance)
7. [ ] [Close sign-up with SIGNUP_MODE=closed](#7-close-sign-up-with-signup_modeclosed)
8. [ ] [Check the administrator list](#8-check-the-administrator-list)
9. [ ] [Set up email, if you need it](#9-set-up-email-if-you-need-it)
10. [ ] [Back up the database](#10-back-up-the-database)
11. [ ] [Test a restore by hand](#11-test-a-restore-by-hand)
12. [ ] [Upgrade with deploy/upgrade.sh](#12-upgrade-with-deployupgradesh)
13. [ ] [Run the doctor](#13-run-the-doctor)
14. [ ] [Read the known limits](#14-known-limits)

## Steps

### 1. Set a strong APP_SECRET

- **Set.** In `.env` next to `compose.yaml`, set `APP_SECRET` to at least 32 random characters. Make one with `openssl rand -base64 32`. That command gives 44 characters.
- **Check.** Start the stack with `docker compose up -d`. If the value is missing or shorter than 32 characters, the app stops at start-up with `APP_SECRET must be at least 32 characters`, or with the same message for a missing value.
- **If you skip it.** Egg stores SSH keys and environment values sealed with this secret. A missing or short value stops Egg from starting. Changing the value later makes every stored key and environment value unreadable.

### 2. Back up the secrets apart from the database

- **Set.** Keep copies of `APP_SECRET`, `LOCAL_MODE_SECRET` (if you use local mode) and the GitHub App private key (if you use the App). Keep them somewhere other than the database backups.
- **Check.** Open the copy and confirm the values match the ones in `.env`. Confirm the copy is not in the same folder or account as `backups/`.
- **If you skip it.** The database holds the sealed SSH keys, and `APP_SECRET` is the only way to open them. A database backup on its own cannot be restored into a working instance. The [self-hosting guide](README.md#backups) says the same.

### 3. Use HTTPS and set APP_URL

- **Set.** In `.env`, set `APP_URL=https://<your name>` and `APP_HOST=<your name>` (the same name without `https://`). Point the DNS record for that name at the server. Open ports 80 and 443 in the firewall and at your provider. Do not open the app port.
- **Check.** Open `https://<your name>/login` in a browser. The page loads with a valid certificate. Run `docker compose ps`. Only the `caddy` service should publish ports, 80 and 443. The `app` service uses `expose` only, so it is reachable inside the Compose network.
- **If you skip it.** Caddy cannot get a certificate until the DNS record points at the server (see `deploy/Caddyfile`). If `APP_URL` does not match the address in the browser, sign-in redirects and writes fail. Sessions use a cookie with the `Secure` flag in a production build, so a plain `http://` address does not keep people signed in. If the app port is reachable directly, a visitor can skip the proxy.

### 4. Set TRUST_PROXY=1 only behind your own proxy

- **Set.** `deploy/.env.example` sets `TRUST_PROXY=1`, because every request reaches Egg through Caddy, and Caddy replaces the `X-Forwarded-For` header. Keep it at `0` on a computer with no proxy in front of Egg.
- **Check.** Step 3 is true: the app is reachable only through Caddy. With `TRUST_PROXY=1`, Egg uses the address that Caddy sets.
- **If you skip it.** With `TRUST_PROXY=1` and no proxy, anyone can send their own `X-Forwarded-For` header and choose the address that the limits count. The sign-in limit is 20 attempts a minute per address. With `TRUST_PROXY=0` behind a proxy, every visitor shares one limit bucket.

### 5. Choose a sign-in method

- **Set.** Read [INDEPENDENCE.md](INDEPENDENCE.md) and choose one or more sign-in methods: an OpenID Connect provider, password accounts, or Hack Club. Local mode is for one owner and cannot be combined with the others. Egg refuses to start with that mix. If you use OpenID Connect, set `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID` and `AUTH_OIDC_CLIENT_SECRET` together, or none of them. For a provider, `AUTH_OIDC_ALLOWED_DOMAINS` limits who can sign in by email domain.
- **Check.** Restart the stack. The login page shows the sign-in method you chose. The doctor (step 13) does not print the `No way to sign in is set up` warning.
- **If you skip it.** Hack Club sign-in lets anyone with a Hack Club account who can reach the site create an account. There is no allow list ([self-hosting guide](README.md#more-than-one-person)). Turning on local mode next to Hack Club sign-in gives two kinds of account, and the local owner cannot turn on Terminal or File changes ([TROUBLESHOOTING](TROUBLESHOOTING.md#3-local-mode-mixed-with-hack-club)).

### Session policy

By default, sign-ins last 30 days. Set `SESSION_MAX_DAYS` to an integer from 1 to 90 to change the absolute lifetime for new sessions; blank keeps the default. Optionally set `SESSION_IDLE_HOURS` from 1 to 2160 to expire unused sessions, and `SESSION_MAX_PER_USER` from 1 to 100 to trim the oldest sessions when an account signs in on too many browsers. Blank optional values leave idle expiry off and the session count unlimited. Restart Egg to apply these settings; `pnpm run doctor` blocks invalid values.

### 6. Claim the instance

- **Set.** Nothing new. Start Egg. While the instance has no administrator, the server log prints a setup token and the address `<APP_URL>/setup`. Find the token with `docker compose logs app`. If you set `SETUP_TOKEN` (16 characters or more), that value is the token instead.
- **Check.** Sign in once with your account. Open `<APP_URL>/setup`, enter the token, and submit. After the claim, the same page refuses the token. The claim is refused when `SECURITY_REPORT_ADMIN_ID` is set.
- **If you skip it.** An instance with no administrator has nobody who can change its settings or read the administrator area. When `SETUP_TOKEN` is not set, the token comes from `APP_SECRET`. Anyone who can read the log or `APP_SECRET` has it. Claim the instance before you tell other people the address.

### 7. Close sign-up with SIGNUP_MODE=closed

- **Set.** In `.env`, set `SIGNUP_MODE=closed`. Then run `docker compose up -d` to apply the change. Do this after step 6. An instance with no administrator always allows new accounts, even when sign-up is closed, so the claim still works in either order. The first administrator is not affected.
- **Check.** Sign in as yourself. Your existing account still works. A new person cannot create an account with any sign-in method. If you have a second test identity, use it to confirm this.
- **If you skip it.** With sign-up open, anyone who can reach an enabled sign-in method can create an account. The administrator setting `signups_enabled` also closes sign-up, but it is set in the app, not in `.env` ([INDEPENDENCE.md](INDEPENDENCE.md#signup-modes)).

### 8. Check the administrator list

- **Set.** Nothing new.
- **Check.** Open `/admin`. The Administrators section shows the configured administrator, if `SECURITY_REPORT_ADMIN_ID` is set. It also lists the administrators that were granted in the app. Every name should be a person you know. You can remove a granted administrator from this list. The configured one cannot be removed there. If nobody can sign in to repair the list, use the host recovery commands in [INDEPENDENCE.md](INDEPENDENCE.md#recover-access-from-the-host).
- **If you skip it.** An administrator you do not know can change instance settings and open the administrator area. The [self-hosting guide](README.md#more-than-one-person) says `/admin` belongs to the account named in `SECURITY_REPORT_ADMIN_ID`. If you use that variable instead of the claim, check the id with `/api/me` while signed in.

### 9. Set up email and security events, if you need them

- **Set.** Email is optional. SMTP is set in the administrator settings. `EMAIL_WEBHOOK_URL` receives organisation invitation emails. For best-effort sign-in and account events, set `SECURITY_EVENT_WEBHOOK_URL`. Use public `https` destinations. Set `EMAIL_WEBHOOK_SECRET` (mail) and a different `SECURITY_EVENT_WEBHOOK_SECRET` (events), each at least 16 characters, to sign the requests; blank means unset. The doctor warns if a destination is not `https`, points to a private host, or is unsigned. In `web/`, use `pnpm run doctor -- --allow-private-webhooks` only for an intentional private destination during local setup.
- **Check.** Create an organisation invitation and confirm the mail receiver gets its JSON POST. Sign in, then check the event receiver for `signin.succeeded`. Confirm it rejects a stale or invalid signature when the shared secret is configured. The event delivery has a 5-second timeout and does not delay the app request.
- **What the docs say.** Sign-in by email code needs either `EMAIL_WEBHOOK_URL` or SMTP. Security events go only to `SECURITY_EVENT_WEBHOOK_URL`; `EMAIL_WEBHOOK_URL` receives invitation messages only. Read [Outbound connections](OUTBOUND-CONNECTIONS.md) for payload fields and event coverage, and the [self-hosting guide](README.md) for a six-line Node receiver.
- **If you skip it.** Email and security event delivery remain off. A failed mail delivery is dropped; without a mail transport, Egg shows an invitation link once. An event request without `SECURITY_EVENT_WEBHOOK_SECRET` is unsigned, and the doctor reports that.

### 10. Back up the database

- **Set.** Run **sh deploy/backup.sh** from the repository root while the stack runs. It makes a consistent SQLite copy, compresses it into **backups/**, sets the folder to mode 700 and keeps the newest 14; set **BACKUP_KEEP** to change the count. To use the app worker instead of cron, set **BACKUP_SCHEDULE_HOURS=24** (or another whole number from 1 to 168). The default **BACKUP_DIR** is a **backups/** folder beside the database file, which is **/data/backups** under Compose. **BACKUP_SCHEDULE_HOURS** is unset by default. Scheduled runs need the worker service to be running.
- **Inspect or run.** An instance administrator can use **GET /api/admin/backups** to see status and recent runs, and **POST /api/admin/backups** to start a backup. Egg returns names and status; the backup files remain on disk.
- **Send it off-server.** Set **BACKUP_RCLONE_REMOTE=encrypted:egg-backups** to use rclone directly, or set **BACKUP_REMOTE_HOOK=/path/to/executable-script**. The hook receives the new file path as its only argument. Example hooks are in **deploy/backup-hooks/**. Set **BACKUP_VERIFY=1** to verify the new copy when Node.js and **web/node_modules** are available.
- **Check.** Confirm a non-empty new file appears in **backups/** and that the remote copy is present. If a remote hook fails, Egg records the failure and keeps the local file. Protect the remote with encryption in transit and at rest. The backup holds sealed values; keep the matching **APP_SECRET** elsewhere.
- **If you skip it.** A lost disk can lose every project, server and deployment record. The backup covers the database only, not **.env**, releases or deployed **shared/** folders ([self-hosting guide](README.md#backups)).

### 11. Test a restore on a spare instance

A restore replaces the database path configured for Egg. Test it on a spare self-hosted instance before relying on the procedure.

- **Set.** Use a spare server copy with the **.env** and **APP_SECRET** that belong with the backup. Stop the app and worker first: **docker compose stop app worker**.
- **Database path.** If **DATABASE_URL** is not the default, set **EGG_DB** to that same database file for backup and restore.
- **Preview.** From the repository root, run **sh deploy/restore.sh backups/egg-<time>.db.gz --dry-run**. The helper verifies the backup first when Node.js is available. If verification fails, restore stops; **--skip-verify** is an explicit override.
- **Restore.** Run **sh deploy/restore.sh backups/egg-<time>.db.gz**. The helper refuses if **docker compose ps** shows the app container running. If Docker is unavailable, stop Egg yourself and pass **--yes**. It moves the old database to **egg.db.before-restore-<UTC>**, preserves any old SQLite sidecars next to it, installs the backup and removes stale **-wal**/**-shm** files.
- **Check.** Run **docker compose up -d**, open the Egg address and check **/login**, then confirm the projects and servers you expect appear.
- **What the backup covers.** Only Egg's database. It does not include **.env**, releases or the **shared/** folders on your deploy targets ([self-hosting guide](README.md#backups)).

### 12. Upgrade with deploy/upgrade.sh

- **Set.** Nothing new. Read what changed before you upgrade. Run `sh deploy/upgrade.sh` from the repository root. The app container must be running. The script does these steps in order:
  1. Backs up the database. It stops if it cannot back up.
  2. Runs `git pull --ff-only` if the folder is a git checkout. Otherwise, put the new files there yourself.
  3. Runs `docker compose build`.
  4. Runs `docker compose up -d --remove-orphans`, then prints the status.
- **Check.** Run `docker compose ps`. The `app` and `worker` services should show as running. Run `docker compose logs -f app worker` and look for migration errors. Open the login page.
- **If you skip it.** Database changes apply when the new version starts. If two processes run migrations at the same time, they can fail with errors such as `SQLITE_BUSY` ([TROUBLESHOOTING](TROUBLESHOOTING.md#6-database-migration-failures)). Going back to an older version after the database changed is not supported. The upgrade script's comments say to check out the old version and restore the backup taken before the upgrade.

### 13. Run the doctor

- **Set.** Nothing new.
- **Check.** On the computer that runs Egg, open a terminal in `web/` and run `pnpm run doctor`. It prints one line per check. A failed check marked with a cross mark means Egg will not start. A warning does not stop Egg. Each failure has a `Fix:` line under it. The command exits with 1 when there is a cross.
- **What it does not check.** The doctor checks the computer only. It does not check Git, the network or the deploy target ([self-hosting guide](README.md#the-doctor)). The docs do not give a command for running the doctor inside the Compose containers. That is not confirmed.
- **If you skip it.** A cross is a problem that stops Egg at start-up. A warning can leave a feature missing without an error.

### 14. Known limits

These limits come from the existing self-hosting docs.

- **Deploy targets.** Only Hack Club Nest is the target Egg was built for. Other Linux servers are not tested. Some screens still use Nest wording. The Domains page only knows Nest's DNS rules, so on your own server its DNS check will not pass ([self-hosting guide](README.md#what-is-nest-specific), [INDEPENDENCE.md](INDEPENDENCE.md#what-egg-still-assumes)).
- **Hack Club wording.** Some pages and in-app guides still refer to Hack Club, even on an instance that does not use it ([INDEPENDENCE.md](INDEPENDENCE.md#what-egg-still-assumes)).
- **Docker steps.** The Docker Compose steps were not run end to end for the guide ([self-hosting guide](README.md#setup-b-on-your-own-server)).
- **Native runtime profiles.** Profiles that use systemd services are not yet verified end to end on a real Nest container ([self-hosting guide](README.md#what-a-deploy-target-needs)).
- **Your own server.** An app listens on a plain `http` port. Egg does not install a web server, a certificate or a firewall rule. Put your own proxy in front and block the app port ([self-hosting guide](README.md#what-is-nest-specific)).
- **Rate limits.** Password sign-in, email-code, login-link, setup-claim, OIDC callback, signup-invite, password-change, and admin login-link requests use shared database counters, so those limits survive restarts and apply across app processes. If the database check fails, the in-memory gate still applies. Other rate limits remain in memory and clear on restart. Stock Caddy cannot rate-limit. Set request limits at your firewall or provider for `/api/webhooks/github`, `/api/hooks/push/<token>` and `/api/security-reports` ([self-hosting guide](README.md#limits-and-request-handling), `deploy/Caddyfile`).
- **Email and password sign-in.** An existing account can turn on email and password sign-in only with Hack Club, because the fresh sign-in needs it. Password accounts (`PASSWORD_ACCOUNTS=1`) are a separate option ([self-hosting guide](README.md#password-sign-in-needs-hack-club)).
- **Who can use the instance.** Anyone who signs in can connect their own servers. Your Egg machine then clones and packs their repositories ([self-hosting guide](README.md#security-notes)).
- **Content policy.** The `script-src` rule still allows inline scripts. A per-request nonce is not in place yet ([self-hosting guide](README.md#limits-and-request-handling)).
- **Failed webhooks.** GitHub does not resend a failed delivery by itself. Redeliver from the App's recent deliveries list ([TROUBLESHOOTING](TROUBLESHOOTING.md#9-webhook-delivery-failures)).
- **Backups.** Backups hold only Egg's database. Releases and `shared/` folders on deploy targets are outside the backup ([self-hosting guide](README.md#backups)).
- **Restore.** There is no automatic restore check and no restore script (step 11).

### Metrics

Set `METRICS_TOKEN` in `.env` to a random value of at least 24 characters, then run `docker compose up -d` to apply it. Leave it blank to keep `/api/metrics` disabled. The endpoint accepts only `Authorization: Bearer <token>`; it does not accept a query-string token. It is rate limited to 120 requests per minute per client address (when `TRUST_PROXY=1` is correctly set behind Caddy).

Add this scrape job to Prometheus and put only the token value in the credentials file:

```yaml
scrape_configs:
  - job_name: egg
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

### Instance health

From `/admin`, an instance administrator can review the running instance's sign-in, sign-up, URL and proxy, worker, migration and mail checks. The report never shows secret values; claim an unclaimed instance at `/setup`. It does not probe OIDC discovery.

### Your data

Each signed-in user can download a versioned JSON copy from Account after a fresh sign-in. It includes their Egg profile and records, but omits secret values, keys, credential hashes and full notification URLs. Account deletion removes the user's Egg records; apps already running on their Nest server keep running without Egg managing them.

## Related

- [Self-hosting guide](README.md)
- [Independence: sign-in without Hack Club](INDEPENDENCE.md)
- [Finishing setup](FINISHING-SETUP.md)
- [Troubleshooting](TROUBLESHOOTING.md)
- [Outbound connections](OUTBOUND-CONNECTIONS.md)
