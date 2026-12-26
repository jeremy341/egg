# Outbound connections

This page lists every host the Egg server contacts on its own, and how to turn each one off. The list comes from the code, not from the other docs. Some calls happen by default. Others happen only when you set a value or use a feature.

Back to the [self-hosting guide](README.md). For the production checklist, see [PRODUCTION.md](PRODUCTION.md).

## Telemetry

Egg sends no telemetry or usage reports. I found no code that does.

The search covered:

- `web/package.json`. It has no analytics, error-reporting or telemetry package.
- `web/src/server` and the rest of `web/src`, excluding test files. Every call to `fetch`, `https.request`, `tls.connect`, `net.connect`, DNS lookups, SMTP and webhook sending was checked. Each one appears in the table below, or in the list of things the Egg server does not contact.
- `web/src/instrumentation.ts`, `web/worker` and `web/scripts`.
- A search for the names of common telemetry and error-reporting services.

This is a search of the code, not a full audit. A call built in an unusual way could be missed.

## Not contacted by the Egg server

These things involve outside hosts, but the Egg server does not start them.

- **Analytics on your deployed sites.** A small script runs in visitors' browsers and sends events to Egg. This is inbound to Egg, not outbound from it. It stops when the browser sends Do Not Track or Global Privacy Control, and on `localhost`. It is off until a project turns it on. Visitor countries come from a database bundled with Egg, not from a web service (`web/src/server/analytics-script.ts`, `web/src/server/analytics-locations.ts`).
- **The Egg command-line tool.** `web/scripts/egg-cli.mjs` sends requests to the address in `EGG_URL`. It runs on your computer.
- **Links and copy buttons.** External documentation links and the ChatGPT link in the copy prompt open only when a person clicks them.
- **Fonts.** The app does not load fonts from Google. `web/src/lib/fonts.ts` bundles them. The file's comment mentions `fonts.googleapis.com`, but no request to that host was found.
- **GitHub App setup script.** `web/scripts/create-github-app.mjs` contacts GitHub only when an operator runs it.
- **Package installs during setup.** `pnpm install` contacts the npm registry. This happens at setup time, not while Egg runs.

## Outbound connections

### On by default

| Destination | When it happens | What is sent | How to disable |
| --- | --- | --- | --- |
| `nest.hackclub.com` and `hackclub.app` | Every 60 seconds from the worker. The interval is `STATUS_PROBE_INTERVAL_MS`, default `60000`. | A plain `GET` with the user agent `Egg-status-check`. No user data, no cookies. | Set `STATUS_PROBE_INTERVAL_MS=0`. This stops all status probes. Source: `web/src/server/nest-status.ts`, `web/src/server/jobs.ts`. |
| Deploy targets, over SSH. Your servers, or the Nest bastion `hackclub.app` on port 22 by default. | When you connect a server and when you deploy. Also on each uptime pass, every `MONITOR_INTERVAL_MS` (default `300000`), and, for a project that sets its own check interval, whenever that interval has passed (looked for every 30 seconds). A project that was stopped on purpose is not contacted by either. | An SSH connection with the key Egg made for that server. Build scripts, source archives, environment values and service commands go to the target. The uptime check reads service state and runs health checks on the target, against `127.0.0.1` ([self-hosting guide](README.md#what-a-deploy-target-needs)). | Disconnect a server to stop all contact with it. Set `MONITOR_INTERVAL_MS=0` to stop the uptime pass and the per-project interval checks. The uptime pass also runs cleanup of closed pull request previews, the post-deploy checks, job failure alerts and several pruning jobs, so `0` stops those as well (`web/src/server/monitor.ts`). |
| Git hosts: `github.com`, `gitlab.com`, `bitbucket.org`, `codeberg.org`, and any Forgejo or other Git server you add | When a project deploys from a repository address. The worker runs `git` on the Egg machine to get the source and any submodules on the same host ([self-hosting guide](README.md#private-git-submodules)). | The request for the repository address. An access header when the project uses a GitHub App installation token, and, for Bitbucket source and for submodules, when the project has a Git connection. It is sent only to the repository's own host (`web/src/server/deploy/build.ts`, `gitEnvironment`; `web/src/server/providers/git-fetch.ts`). | No setting turns this off. Do not add projects from these hosts. |
| Container and package registries, for example Docker Hub, npm and PyPI | When a deploy target installs dependencies or pulls an image. The request comes from the deploy target, not from the Egg machine. | Whatever the package manager or the container tool sends. Not confirmed which hosts each project uses. | No Egg setting. Control it on the deploy target if you need to. |

### Only when you set a value

| Destination | When it happens | What is sent | How to disable |
| --- | --- | --- | --- |
| Your OpenID Connect provider (`AUTH_OIDC_ISSUER`) | When someone starts sign-in: discovery. When the provider calls back: token request. When the ID token needs the signing keys: key set request. The userinfo request happens only when the ID token has no email or name. Discovery is cached for 10 minutes. | Discovery: a `GET` to `<issuer>/.well-known/openid-configuration`. Token: the code, the PKCE verifier, the client id and the client secret. Keys: a `GET` to the provider's `jwks_uri`, made by the `jose` library. Userinfo: the access token. | Unset `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID` and `AUTH_OIDC_CLIENT_SECRET`. The three must be set together, so unset all three. Source: `web/src/server/auth/oidc.ts`. |
| Hack Club Auth (`auth.hackclub.com`) | When someone signs in with Hack Club, and when a fresh sign-in is needed for a change. | Token and profile requests with the client id, the client secret, the code and an access token. | Leave `HACKCLUB_CLIENT_ID` or `HACKCLUB_CLIENT_SECRET` empty. Hack Club sign-in needs both values. Source: `web/src/server/auth/hackclub.ts`. |
| GitHub: `api.github.com` and `github.com` | When the GitHub App is set up: installation tokens, repository lists and reads, branch and commit checks, pull request preview comments, deploy keys, the GitHub build workflow, and sign-in with GitHub. Some of these run during a deploy or an uptime pass. | App token requests signed with your App private key. Then repository names, branch names, commit SHAs and comment text. For sign-in, the OAuth code and client secret, sent to `github.com/login/oauth/access_token`. | Leave the GitHub App values empty. `githubConfigured()` in `web/src/server/config.ts` returns false. The GitHub connect route checks this and refuses. Public repositories still need `git clone` (see the Git hosts row). Sources: `web/src/server/github/*.ts`, `web/src/server/api-v1-github.ts`, `web/src/server/builds/*.ts`, `web/src/server/ssh-keys.ts`, `web/src/server/repo-read.ts`, `web/src/server/root-detect.ts`. |
| Git provider APIs: `gitlab.com`, `api.bitbucket.org`, `codeberg.org`, and any Forgejo or other instance you connect | When a deploy reports its state on a commit (`pending`, `success` or `failure`). When you list repositories from a connected provider. | Repository path, commit SHA, the state, and a link back to Egg. For a listing, the token of your connection. Only public `https` hosts are used. Addresses that are private or internal are refused (`web/src/server/providers/api.ts`). | No global setting. Do not connect or deploy from those hosts. GitHub commit statuses are not sent by this code: `reportCommitStatus` returns `reported: false` for GitHub (`web/src/server/deploy/commit-status.ts`). |
| Hack Club status page (`status.hackclub.app`) | When someone opens `/nest-status` or calls `/api/status/nest`, and the last read is more than 60 seconds old. Many visitors share one read each minute. | A `GET` with the user agent `Egg-status-check`. | No setting. If the request fails, the page shows the status as unavailable. Blocking the host at your firewall has the same effect. Sources: `web/src/server/nest-official.ts`, `web/src/server/nest-status-cache.ts`. |
| Discord and Slack webhooks: `discord.com`, `discordapp.com` (including the `ptb.` and `canary.` forms), and `hooks.slack.com` | When a deployment finishes or fails, and when you press **Send test message**. Check the project's notification settings for any other events. | A short message: the project name, branch, short commit, outcome, and a link to the deployment in Egg. Slack text is escaped. Discord messages allow no mentions. | Delete the URL in the project's **Notifications** settings, or delete the destination. Only these hosts and paths are accepted (`web/src/server/notify.ts`). |
| Custom webhooks and notification destinations, at any public `https` address on port 443 | When a deployment event happens, for each webhook or destination you set up. Webhook sends try up to three times, with a pause between tries. | Signed webhooks: a JSON event with identifiers, branch, commit, state and time, and an HMAC signature header. The content is listed in the privacy page (`web/src/app/(marketing)/privacy/page.tsx`). Generic destinations: unsigned JSON with the event, project id and slug, a title, detail, link and time. The address must resolve only to public addresses. Redirects are not followed. | Delete the webhook in the account or project settings, or delete the destination. Sources: `web/src/server/webhooks.ts`, `web/src/server/notify.ts`, `web/src/server/webhook-net.ts`. |
| SMTP server (host and port you set in the administrator settings) | When an email destination sends a message, and, for sign-in codes and organisation invitations, when `EMAIL_WEBHOOK_URL` is not set. | The sender and recipient addresses, the subject, and the message text (title, detail and link). The SMTP username and password, sent with `AUTH PLAIN`. | Do not save SMTP settings, and do not create email destinations. With a username set, Egg signs in only over TLS: if the secure option is off and the server does not offer STARTTLS, nothing is sent (`web/src/server/smtp.ts`, `sendMail`). |
| Cloudflare Turnstile: `challenges.cloudflare.com` (only when `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` are both set) | When someone submits password sign-up or requests an email sign-in code. Egg checks the widget token with Cloudflare's siteverify. | A `POST` of form fields: your secret key, the widget token, and the client address when Egg knows it. The browser also loads the widget script and frame from this host on pages that show the sign-up or email-code form. | Leave both Turnstile keys empty. With the keys unset, nothing is sent. Source: `web/src/server/bot-protection.ts`. |
| `EMAIL_WEBHOOK_URL` (an `https` address you set) | When an organisation invitation is created or sent again, and the URL is set. | A `POST` with JSON: `to`, `subject` and `text`. The text contains the invitation link, which lets the person who gets it join. When `EMAIL_WEBHOOK_SECRET` is set, the request has an HMAC-SHA256 signature and timestamp header. | Leave it unset. A failed delivery is dropped; without a mail transport, Egg shows the invitation link once instead. Sources: `web/src/server/mail.ts`, `web/src/server/invitations.ts`. |
| `SECURITY_EVENT_WEBHOOK_URL` (an `https` address you set) | After successful or failed sign-in, account registration or password change, adding or removing a passkey, administrator grant/removal, first instance claim, session revoke-all, and sign-up invitation creation. | A fire-and-forget JSON `POST` with `id`, `type`, `at`, optional `userId`, and a size-limited `detail`. Failed sign-ins have no user id. It never includes email addresses, submitted passwords or email codes, tokens or secret values. When `EMAIL_WEBHOOK_SECRET` is set, the request has the same HMAC-SHA256 signature and timestamp headers as mail. With no secret, it is unsigned. Delivery times out after 5 seconds and does not delay the caller. | Leave it unset. `pnpm run doctor` warns for non-https or private destinations and for unsigned requests; use `--allow-private-webhooks` only for private local destinations. Source: `web/src/server/security-events.ts`. |

### When someone uses a feature

| Destination | When it happens | What is sent | How to disable |
| --- | --- | --- | --- |
| Domain DNS lookups, through the system resolver on the Egg machine | When the Domains page loads, for active domains. When a domain check runs. | The domain name, in `A`, `TXT` and `CNAME` queries. | No setting. Do not add domains. Source: `web/src/server/domains.ts`, `web/src/app/(app)/domains/page.tsx`. |
| The domain itself, on port 443 | When you press verify on a domain, or call the domain verify API. | A `GET` to `/` and to the health path, with the `Host` header and the user agent `egg-check`. Only the status code is read. The body is discarded. Only public addresses are used. | No setting. Do not press verify or call the verify API. Sources: `web/src/server/app-check.ts`, `web/src/server/domains.ts` (`checkDomainApp`). |

## Turning off everything optional

To run an instance that makes no optional outside calls:

1. Leave these empty: the GitHub App values, the OpenID Connect values, the Hack Club values, the SMTP settings, `EMAIL_WEBHOOK_URL`, and `SECURITY_EVENT_WEBHOOK_URL`.
2. Set `STATUS_PROBE_INTERVAL_MS=0`.
3. Do not create email, Discord, Slack or custom webhook destinations, and do not add a notification URL.
4. Do not deploy from Git hosts, and do not use the Domains verify check.

Egg still connects to each deploy target over SSH. That connection is required for deploys.

## Things to know

- **SMTP credentials.** `AUTH PLAIN` only base64-encodes the username and password, so Egg sends them only over TLS. Without a username, a message can still go unencrypted to a server that offers no STARTTLS (`web/src/server/smtp.ts`).
- **The webhook URLs have separate jobs.** `EMAIL_WEBHOOK_URL` receives mail such as organisation invitations; without it, invitations go through the saved SMTP server. `SECURITY_EVENT_WEBHOOK_URL` receives account and sign-in security events. Each has its own signing secret (`EMAIL_WEBHOOK_SECRET`, `SECURITY_EVENT_WEBHOOK_SECRET`) so a receiver of events cannot sign mail requests; a request is unsigned when its secret is not set.
- **`MONITOR_INTERVAL_MS=0` stops more than the uptime check.** The same pass runs pull request preview cleanup and other jobs (see the deploy targets row).

## Not confirmed

- Which GitHub calls, if any, run when the uptime pass cleans up a closed pull request preview (`web/src/server/github/pulls.ts`).
- What triggers Egg to add or remove its SSH key as a deploy key on a GitHub repository (`web/src/server/ssh-keys.ts`).
- Which package and container registry hosts a deploy target contacts for each project.
- Whether the Domains page checks every domain on each load, or only some.
- Whether any setting or route turns off the domain HTTPS check that runs automatically. I found no automatic trigger; the checks I found run when you press verify or call the API.

## Files checked

- `web/package.json`
- `web/src/server/**` (non-test files), including `config.ts`, `mail.ts`, `smtp.ts`, `notify.ts`, `webhooks.ts`, `webhook-net.ts`, `net-guard.ts`, `invitations.ts`, `monitor.ts`, `jobs.ts`, `nest-status.ts`, `nest-status-cache.ts`, `nest-official.ts`, `analytics-script.ts`, `analytics-locations.ts`, `auth/oidc.ts`, `auth/hackclub.ts`, `github/*.ts`, `api-v1-github.ts`, `builds/*.ts`, `deploy/build.ts`, `deploy/commit-status.ts`, `providers/*.ts`, `domains.ts`, `app-check.ts`, `ssh-keys.ts`, `repo-read.ts`, `root-detect.ts`, `registry-credentials.ts`, `ssh/connection.ts`
- `web/src/app/api/**` and `web/src/app/(marketing)/privacy/page.tsx`
- `web/src/components/**` (for browser requests)
- `web/src/lib/fonts.ts`, `web/src/instrumentation.ts`
- `web/scripts/*.mjs` and `web/scripts/*.ts`
- `web/worker/**` (not read in full; searched for the same call patterns)

## Related

- [Self-hosting guide](README.md)
- [Independence: sign-in without Hack Club](INDEPENDENCE.md)
- [Production checklist](PRODUCTION.md)
