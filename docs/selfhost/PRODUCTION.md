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
10. [ ] [Back up with deploy/backup.sh](#10-back-up-with-deploybackupsh)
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
- **Check.** Open `/admin`. The Administrators section shows the configured administrator, if `SECURITY_REPORT_ADMIN_ID` is set. It also lists the administrators that were granted in the app. Every name should be a person you know. You can remove a granted administrator from this list. The configured one cannot be removed there.
- **If you skip it.** An administrator you do not know can change instance settings and open the administrator area. The [self-hosting guide](README.md#more-than-one-person) says `/admin` belongs to the account named in `SECURITY_REPORT_ADMIN_ID`. If you use that variable instead of the claim, check the id with `/api/me` while signed in.

### 9. Set up email, if you need it

- **Set.** Email is optional. Two settings exist. SMTP is set in the administrator settings. `EMAIL_WEBHOOK_URL` is an `https` address in `.env`. Use the secure option for SMTP, or a server that offers STARTTLS. If neither is true, Egg still sends the SMTP password, without encryption.
- **Check.** The docs do not say which features send email. Test the feature you plan to use, and confirm the message arrives.
- **What the docs say.** Email is optional. The docs say Egg sends email through SMTP or `EMAIL_WEBHOOK_URL` when you set one of them. Sign-in does not need either ([INDEPENDENCE.md](INDEPENDENCE.md)).
- **If you skip it.** Nothing breaks. Email does not arrive. Note what `EMAIL_WEBHOOK_URL` covers: it is used only for organisation invitation emails (`web/src/server/invitations.ts`), and the POST carries no signature (`web/src/server/mail.ts`). Do not rely on it for security alerts. A failed delivery is dropped.

### 10. Back up with deploy/backup.sh

- **Set.** Nothing new. Run `sh deploy/backup.sh` from the repository root while the stack runs. The script takes a consistent copy with SQLite's own backup, gzips it into `backups/`, and keeps the newest 14. Change the count with `BACKUP_KEEP`. Egg does not schedule the script. The script's comments mention cron, so you can run it from cron yourself.
- **Check.** Run `ls -l backups/`. A new file named `egg-<time>.db.gz` appears, and its size is more than zero. The script sets the folder to mode 700.
- **If you skip it.** Without a backup, a lost disk loses every project, server and deployment record. The copy is useless without `APP_SECRET` (step 2). The script writes only to the local `backups/` folder, so copy the file somewhere else yourself. The copy holds sealed keys and should be treated as secret.
- **What the backup covers.** Only Egg's database. It does not include `.env`, the releases or the `shared/` folders on your deploy targets ([self-hosting guide](README.md#backups)).

### 11. Test a restore by hand

Egg has no automatic restore check. There is no restore script. A backup you have not restored is not proven to work, so test one yourself on a schedule you choose.

- **Set.** Nothing new. For part one, use a new empty folder outside the live data folder. In the commands below, `<EGG_DATA_DIR>` means the folder set in `.env`.
- **Check, part one (the file).**
  1. Make a new folder, for example `restore-test`. Write the newest backup into it: `gunzip -c backups/egg-<time>.db.gz > restore-test/egg.db`.
  2. Run `sqlite3 restore-test/egg.db "PRAGMA integrity_check;"`. The answer should be `ok`.
  3. Run `sqlite3 restore-test/egg.db "SELECT count(*) FROM projects;"`. The count should match what you expect.
  4. Or run the checker from the [self-hosting guide](README.md#check-a-backup). It does steps 2 and 3 for you and also confirms that `APP_SECRET` opens a sealed key. Run it from `web/`: `node --env-file-if-exists=../.env scripts/verify-backup.mjs ../backups/egg-<time>.db.gz --app-secret-env`. It exits 0 only when every required check passes.
- **Check, part two (a full restore, on a spare copy of the server).**
  1. Run `docker compose stop app worker`.
  2. Keep the current database file. Copy `<EGG_DATA_DIR>/egg.db` to a safe name.
  3. Write the backup over it: `gunzip -c backups/egg-<time>.db.gz > <EGG_DATA_DIR>/egg.db`. Give the file to uid 1000, the container user: `sudo chown 1000:1000 <EGG_DATA_DIR>/egg.db`.
  4. Use the `.env` that belongs with that backup. Its `APP_SECRET` must match the one that sealed the keys.
  5. Run `docker compose up -d`. Sign in and check that a project and a server appear.
- **If you skip it.** A backup that cannot be restored gives no protection. Restoring an older database over a newer one can lose the newer rows. Keep the backup from before an upgrade, and do not run older code against a newer database ([self-hosting guide](README.md#updating)).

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
- **Rate limits.** The limits are kept in memory, so a restart clears them. Stock Caddy cannot rate-limit. Set request limits at your firewall or provider for `/api/webhooks/github`, `/api/hooks/push/<token>` and `/api/security-reports` ([self-hosting guide](README.md#limits-and-request-handling), `deploy/Caddyfile`).
- **Email and password sign-in.** An existing account can turn on email and password sign-in only with Hack Club, because the fresh sign-in needs it. Password accounts (`PASSWORD_ACCOUNTS=1`) are a separate option ([self-hosting guide](README.md#password-sign-in-needs-hack-club)).
- **Who can use the instance.** Anyone who signs in can connect their own servers. Your Egg machine then clones and packs their repositories ([self-hosting guide](README.md#security-notes)).
- **Content policy.** The `script-src` rule still allows inline scripts. A per-request nonce is not in place yet ([self-hosting guide](README.md#limits-and-request-handling)).
- **Failed webhooks.** GitHub does not resend a failed delivery by itself. Redeliver from the App's recent deliveries list ([TROUBLESHOOTING](TROUBLESHOOTING.md#9-webhook-delivery-failures)).
- **Backups.** Backups hold only Egg's database. Releases and `shared/` folders on deploy targets are outside the backup ([self-hosting guide](README.md#backups)).
- **Restore.** There is no automatic restore check and no restore script (step 11).

## Related

- [Self-hosting guide](README.md)
- [Independence: sign-in without Hack Club](INDEPENDENCE.md)
- [Finishing setup](FINISHING-SETUP.md)
- [Troubleshooting](TROUBLESHOOTING.md)
- [Outbound connections](OUTBOUND-CONNECTIONS.md)
