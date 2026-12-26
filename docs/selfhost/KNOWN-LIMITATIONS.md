# Known limitations

What Egg does not do, or has not been tried, when you run it yourself. It is collected from the other self-host guides. Follow the links for the detail.

## Not yet proven on real hosts

- Egg was built for Hack Club Nest. Other Linux servers meet the [deploy target requirements](README.md#what-a-deploy-target-needs) on paper, but have not been tested.
- The runtime profiles have not been verified end to end on a real Nest container ([what a deploy target needs](README.md#what-a-deploy-target-needs)).
- The one-command installer and the Docker Compose steps have not been run end to end on a real server ([install guide](INSTALL.md), [server setup](README.md#setup-b-on-your-own-server)).
- Windows is not part of the automated checks, and `pnpm fake-nest` needs WSL there ([what works where](README.md#what-works-where)).

## Your apps

- Egg cannot put a password or sign-in in front of a deployed app. Every address is public unless your own reverse proxy or the app protects it ([protecting addresses](README.md#protecting-deployed-project-addresses)).
- On a server you own, Egg installs no web server, certificate or firewall rule. Apps listen on a plain `http` port on `0.0.0.0` ([security notes](README.md#before-you-open-egg-beyond-localhost)).
- The Domains page only knows Nest's DNS rules, so its check does not pass on another server ([what is Nest specific](README.md#what-is-nest-specific)).
- Some screens and guides still use Hack Club or Nest wording.

## Builds and deploys

- Builds run on the deploy target, under a memory cap, one at a time on each container, for at most 15 minutes ([where builds run](README.md#where-builds-run)).
- A build needs `systemd-run`, cgroup v2 memory control and 2048 MB of free disk.
- A computer at `localhost` cannot receive push webhooks ([webhooks](README.md#webhooks-need-an-address-github-can-reach)).
- GitHub does not resend a failed webhook delivery. Redeliver it from the GitHub App, or deploy from Egg.
- The cleanup delay does not drain traffic: stopping an app causes downtime.

## Accounts and sign-in

- Local mode has exactly one account, and cannot be combined with other sign-in methods ([more than one person](README.md#more-than-one-person)).
- With Hack Club set up and sign-up open, anyone with a Hack Club account who can reach your site can make an account. Set `SIGNUP_MODE` to `invite_only` or `closed` to limit this.
- A production build keeps the sign-in cookie only over `https` (or on `localhost`).
- Mail server settings have no settings page. An instance administrator saves them through the API.

## Data and upgrades

- A database backup is useless without `APP_SECRET`. Keep the two apart, and keep both ([backups](README.md#backups)).
- Going back to an older version after database changes is not supported ([updating](README.md#updating)).
- `pnpm run doctor` does not read the Compose settings ([production checklist](PRODUCTION.md)).
- The restore helper does not stop the worker or set the file owner for you.

## Security and limits

- The content security policy still allows inline scripts.
- Only sign-in, sign-up, setup-claim and administrator login-link attempts are rate limited across restarts. Other limits are held in memory. Stock Caddy cannot rate limit, so set limits at your firewall for the public webhook and report routes ([limits](README.md#limits-and-request-handling)).
- Per-address limits work only with `TRUST_PROXY=1` behind a proxy you run.

For the ranked list of gaps when running without Hack Club or Nest, see [self-host-gaps.md](../design/self-host-gaps.md).
