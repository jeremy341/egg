# Run Egg without Hack Club

Egg does not need a Hack Club account to run. This guide covers how to run an instance with sign-in that does not use Hack Club, and what Egg still assumes.

The settings named here are read in `web/src/server/config.ts`. The rules are in `web/src/server/auth/oidc.ts`, `web/src/server/setup-claim.ts`, `web/src/server/instance-flags.ts` and `web/src/app/api/auth/reauth/route.ts`.

## What works with no Hack Club account at all

- Signing in, with one of the methods in the next section.
- Creating projects, connecting servers and deploying to a server you own. Deploy targets are reached over SSH and do not depend on sign-in.
- GitHub integration, if you set up a GitHub App (see the [self-hosting guide](README.md)).
- The administrator area, the backup scripts and the rest of the instance settings.
- Email, if you set `EMAIL_WEBHOOK_URL` (invitations and sign-in codes), or save SMTP settings with `PUT /api/v1/smtp` (sign-in codes and email notifications).

Hack Club is one of four sign-in methods. It is optional.

## Choose a sign-in method

| Method | Turned on by | Who can sign in | Good for |
| --- | --- | --- | --- |
| OpenID Connect provider | `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID`, `AUTH_OIDC_CLIENT_SECRET` | Anyone your provider lets in (you can limit this by email domain) | Several people, with one login they already use (Keycloak, Authentik, Google, Okta and others) |
| Password accounts | `PASSWORD_ACCOUNTS=1` | Anyone who creates an account with an email and a password | Several people, when you do not run an identity provider |
| Email code | `EMAIL_CODE_SIGNIN=1`, and a mail transport (`EMAIL_WEBHOOK_URL` or SMTP settings) | Anyone who can read the mail for an address they type on the login page | Several people, with no password to manage and no identity provider |
| Hack Club | `HACKCLUB_CLIENT_ID`, `HACKCLUB_CLIENT_SECRET` | Anyone with a Hack Club account who can reach your site | Hack Club members |
| Local mode | `LOCAL_MODE=1`, `LOCAL_MODE_SECRET` | One account, the owner, on your own computer | One person, running Egg locally |

Do not combine local mode with the other three. Egg refuses to start with `LOCAL_MODE=1` together with an OpenID Connect provider or `PASSWORD_ACCOUNTS`, or with Hack Club values. Local mode is for one owner only.

Methods can be combined with each other, except as above. For example, an OpenID Connect provider and password accounts can both be on.

## OpenID Connect (any provider)

Egg uses the standard OpenID Connect sign-in. It works with any provider that publishes a discovery document at `<issuer>/.well-known/openid-configuration`.

### Steps

1. In your provider, create an OpenID Connect client (sometimes called an application). Use the confidential type, with a client secret.
2. Set the redirect URI to `<APP_URL>/api/auth/oidc/callback`. The path must match exactly, including the scheme and the port.
3. Copy the issuer URL, the client id and the client secret.
4. Set these in `.env.local` (local install) or `.env` (Docker Compose install):

   ```
   AUTH_OIDC_ISSUER=https://idp.example.com/realms/egg
   AUTH_OIDC_CLIENT_ID=egg
   AUTH_OIDC_CLIENT_SECRET=...
   AUTH_OIDC_NAME=Example SSO
   ```

5. Restart Egg. The login page shows **Continue with Example SSO**.

Set the three `AUTH_OIDC_` values together. Egg refuses to start with only some of them.

### Optional settings

| Variable | Default | What it does |
| --- | --- | --- |
| `AUTH_OIDC_NAME` | `your identity provider` | The name in the button text, up to 40 characters. |
| `AUTH_OIDC_SCOPES` | `openid profile email` | Scopes to request. `openid` is added if missing. |
| `AUTH_OIDC_ALLOWED_DOMAINS` | empty | Comma-separated email domains allowed to sign in, for example `example.com,example.org`. Empty means any account at the provider can sign in. |
| `AUTH_OIDC_TRUST_EMAIL` | `0` | `1` believes the provider's email address even when it does not send `email_verified`. Turn it on only if you trust the provider. |

If you set `AUTH_OIDC_ALLOWED_DOMAINS`, the address must be verified. An unverified address is refused, even on a listed domain.

### Keycloak example

- Issuer: `https://keycloak.example.com/realms/egg`
- Client: create a client with **Client authentication** on, and the standard flow enabled.
- Valid redirect URI: `https://egg.example.com/api/auth/oidc/callback`

```
APP_URL=https://egg.example.com
AUTH_OIDC_ISSUER=https://keycloak.example.com/realms/egg
AUTH_OIDC_CLIENT_ID=egg
AUTH_OIDC_CLIENT_SECRET=paste-the-secret-from-keycloak
AUTH_OIDC_NAME=Keycloak
```

### Authentik example

- Issuer: the issuer URL shown on the provider's page for the Egg application, for example `https://authentik.example.com/application/o/egg/`. A trailing slash is accepted.
- Redirect URI (in the provider's **Redirect URIs** field): `https://egg.example.com/api/auth/oidc/callback`

```
APP_URL=https://egg.example.com
AUTH_OIDC_ISSUER=https://authentik.example.com/application/o/egg/
AUTH_OIDC_CLIENT_ID=paste-the-client-id
AUTH_OIDC_CLIENT_SECRET=paste-the-client-secret
AUTH_OIDC_NAME=Authentik
```

Check the exact issuer and endpoint names in your provider's documentation; they differ between products.

### Local testing

A local issuer can use `http://localhost`. Any other issuer must use `https`. Egg refuses a plain `http` issuer on a remote address.

### How Egg checks the provider

- The discovery document must name the same issuer that is configured.
- The sign-in code is exchanged with PKCE and the client secret.
- The ID token's signature, issuer, audience, expiry and nonce are checked before Egg believes any claim.
- Accounts are keyed by the issuer and the provider's `sub`. They are never merged by email. If a person's email changes at the provider, they keep the same Egg account. A different provider cannot take over an account, even with the same email.

### Require SSO for an organization

An organization's admin claims an email domain it controls. They publish the TXT record `_egg-verify.<domain>` with the value Egg shows, then check it. A domain can be verified by one organization only. Public mail providers such as `gmail.com` cannot be claimed.

Once a domain is verified, an owner who is signed in through this provider can turn on **Require SSO**. While it is on, members whose email is on that domain can sign in only through this provider. Password, email code, passkey, Hack Club and one-time link sign-in are refused for them, and their sessions from those methods end. Instance administrators are never held to it. The rule does nothing while OpenID Connect is not configured. Egg also refuses to turn it on when `AUTH_OIDC_ALLOWED_DOMAINS` would refuse the verified domain.

Things to know before you turn it on:

- An OpenID Connect sign-in is its own Egg account, keyed by the provider's identity. It is not linked to an existing password or Hack Club account. Add members by the sign-in they will use.
- To switch it off from the host, run `pnpm run admin -- require-sso-off <organization-id-or-slug>` from `web/`. It is recorded in the audit log as `host.require_sso_off`.
- To stop enforcing it everywhere without changing the stored settings, set `EGG_DISABLE_REQUIRE_SSO=1` in the environment and restart Egg. Remove it to enforce again.

## Password accounts

Password accounts let people create an account with an email address, a name and a password. No outside provider is needed.

### Steps

1. Set `PASSWORD_ACCOUNTS=1` in `.env.local` or `.env`, and restart Egg.
2. On the login page, open the create-account form (it appears only when `PASSWORD_ACCOUNTS=1` is set).
3. Enter a name, an email address and a password of at least 12 characters.
4. Egg shows a recovery key once. Save it. It is the only way to reset the password if it is forgotten.

Accounts made this way have ids that start with `pw:`. An account is one email address; a second account cannot use an address already in use.

To stop new accounts, set `SIGNUP_MODE=closed` (see [Signup modes](#signup-modes)). People who already have an account can still sign in.

## Email code sign-in

Email code sign-in sends a six-digit code to an address. Enter the code on the login page and you are signed in. No password and no identity provider are needed.

### Steps

1. Set up mail: either `EMAIL_WEBHOOK_URL`, or SMTP settings, which an instance administrator saves with `PUT /api/v1/smtp`. There is no settings page for SMTP. Without one of them the option does not appear.
2. Set `EMAIL_CODE_SIGNIN=1` in `.env.local` or `.env`, and restart Egg.
3. On the login page, choose **Email me a sign-in code**, enter your address, then the code.

The rules, all enforced by the server:

- A code is valid for 10 minutes and works once. A new code makes the older ones stop working.
- Only a keyed digest of the code is stored, never the code. Egg answers a request the same way whether or not an account exists, so the login page does not reveal which addresses have accounts.
- After five wrong codes the code is burned and you need a new one. Requests and guesses are rate limited per address and per client address.
- An account made this way has an id that starts with `em:`, and its address is treated as verified by the code. If your address already belongs to an account that signs in another way (Hack Club, an identity provider, or a password account), Egg refuses the code and does not merge the two.
- Closing sign-up with `SIGNUP_MODE=closed` stops new accounts from this method, and people who already have one can still sign in.

Confirming a sensitive step again is done with a new code sent to the account's own address, on the confirmation page. An account with a password can use the password instead.

## Claim the first administrator

An empty instance has no administrator. Until one is claimed, the instance has no one who can change its settings or read the administrator area.

1. Start Egg. While the instance has no administrator, the server log prints a setup token and the address `<APP_URL>/setup`.
2. Sign in once with your account (any sign-in method). Create the account first if you have not yet.
3. Open `<APP_URL>/setup`, enter the setup token, and submit. You become the administrator.

Where the token comes from:

- If `SETUP_TOKEN` is set (16 characters or more), that value is the token. Use it if you do not want to read the log.
- Otherwise the token is derived from `APP_SECRET`. It is the same on every start and needs no stored value. Anyone who can read `APP_SECRET` already controls the instance.

The claim is refused when:

- `SECURITY_REPORT_ADMIN_ID` is set. That variable already names the administrator.
- Any administrator exists already.
- The token is wrong. The refusal message is the same as for an already-claimed instance, so the form cannot be used to check whether an instance is claimed.

Claiming is a single database step. Two people claiming at the same time cannot both succeed.

## Recover access from the host

If nobody can sign in, an operator with shell access can run `pnpm run admin -- list-users` from `web/`, then use `grant-admin <email-or-id>`, `set-password <email-or-id>`, `revoke-sessions <email-or-id>` or `require-sso-off <organization-id-or-slug>`. The tool reads `DATABASE_URL` from `web/.env.local`, defaulting to `file:./data/egg.db`; pass `--db <path>` for another database file. Passwords come from `EGG_NEW_PASSWORD` or a hidden terminal prompt, and setting one ends that account's sessions. Every change is recorded in the audit log as `host-cli`. `revoke-admin` protects the configured `SECURITY_REPORT_ADMIN_ID` and the last administrator unless you pass `--force`.

## Sign in with a one-time link

An operator can sign an existing account in without its identity provider by running `pnpm run admin -- login-link <email-or-id> [--minutes N]` from `web/`. The command prints a single-use URL once; it expires after 15 minutes by default and can last up to 24 hours. Opening the link shows a confirmation page, and the token is spent only when the person presses **Sign in**. The audit log records the host action as `host.login_link`.

## Signup modes

The environment chooses whether sign-up is open, invitation-only, or closed. The administrator switch can also close sign-up.

| Control | Where | Effect |
| --- | --- | --- |
| `SIGNUP_MODE=open` | Environment (default) | New accounts are allowed. |
| `SIGNUP_MODE=invite_only` | Environment | New accounts need a valid, unused invitation addressed to the same email. Invitations expire after 7 days by default. |
| `SIGNUP_MODE=closed` | Environment | No new accounts from any sign-in method. Existing people keep signing in. |
| `signups_enabled` | Administrator settings | Closes new accounts when set to `false`. |

An instance with no administrator and no users allows one first account, even when sign-up is invitation-only or closed. This lets the owner make the account they need to claim the instance.

The first administrator is not affected by closing sign-up.

With Hack Club or an OpenID Connect provider, invitation-only mode checks the provider's email before creating an account. Closing sign-up stops the provider from creating accounts on first sign-in. Existing accounts are unaffected.

## Confirming again (fresh sign-in)

Some changes need a sign-in from the last 5 minutes. These are: turning on **Terminal** or **File changes** for a server, turning on password sign-in for an account, and similar administrator actions. Turning a switch off never needs one.

How each account confirms:

| Account type | What happens |
| --- | --- |
| Password account (`pw:`) | You type your password again on the confirmation page. |
| Email code account (`em:`) | You get a new code at your address on the confirmation page. If it also has a password, you can type the password instead. |
| OpenID Connect account (`oidc:`) | Egg sends you to your provider to sign in again. The provider must report a sign-in from the last 5 minutes. |
| Hack Club account | Egg sends you to Hack Club to sign in again, as the same account. |
| Local owner | You type the local password again on the confirmation page. |

If an account's own method is not set up on the instance, Egg uses the account's password if it has one. Otherwise Egg returns to Account and does not turn the change on.

An account that has added a passkey can confirm with it instead, on the same confirmation page. See [Passkeys](README.md#passkeys).

## What Egg still assumes

- **The deploy target.** The SSH host for a new server defaults to `hackclub.app`, the Nest bastion. This is set by `NEST_HOST` and `NEST_PORT` in `web/src/server/config.ts` (defaults `hackclub.app` and `22`). Set them before you add a server. Each server keeps the host and port it had when you added it.
- **Other hosts are untested.** The [self-hosting guide](README.md) says so for hosts other than Nest. Egg has been written for Nest. Connecting to your own Linux server works in principle, but it has not been tested as widely, and some pages still use Nest wording (for example, the Domains page expects Nest's DNS rules).
- **Hack Club wording.** Some pages and in-app guides still refer to Hack Club, even on an instance that does not use it.

## Outbound connections

Egg makes outbound connections only for features you use. It sends no telemetry.

- **GitHub**, for the GitHub App, repository information, cloning and sign-in with GitHub, if you set up the app.
- **Your OpenID Connect provider**, if you set `AUTH_OIDC_ISSUER`: discovery, token and key requests when someone signs in.
- **Hack Club Auth**, if you set the Hack Club values.
- **Email**, through the SMTP settings or `EMAIL_WEBHOOK_URL`, if you set one of them.
- **Notification URLs**, such as Discord, Slack or a custom webhook, only if you configured them.
- **Your deploy targets, over SSH.** Source, environment variables and service commands go to the server you connected.
- **Domain checks.** The Domains page checks DNS and makes an HTTPS request to your domain.
- **Nest status.** The public Nest status page reads Hack Club's status page, if you use it.
- **Package registries.** Builds on a deploy target may download dependencies from package registries.

Nothing else is sent. Egg does not report usage or errors to its authors.

## Related

- [Self-hosting guide](README.md)
- [FAQ](FAQ.md)
- [Finishing setup](FINISHING-SETUP.md)
