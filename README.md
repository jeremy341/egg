# Egg

Deploy GitHub projects to a [Hack Club Nest](https://guides.hackclub.app/) container you already have. Egg connects to that container over SSH and gives you a dashboard for builds, previews, logs, and rollbacks.

Egg is an independent project by a Hack Club member. It is not operated by Hack Club or the Nest team.

**Status: pre-release (0.1.0).** The production build passes, but Egg has not yet been verified end to end on a real Nest container and some roadmap items are open. See [release readiness](docs/release-readiness.md) for the current verdict and blockers, and the [changelog](CHANGELOG.md) for what is coming.

![Egg homepage with links to deploy a project and read the docs](docs/images/home.png)

## Deploy a project

1. Run Egg using the quick start below or the [self-hosting guide](docs/selfhost/README.md).
2. Connect your Nest container. Egg gives you a dedicated SSH public key to add in the Nest dashboard.
3. Import a GitHub repo, choose the production branch, and deploy. For GitHub Actions builds, Egg can open a pull request in the app's repo with the build workflow. Review that workflow before merging it.
4. Open the deployment to watch the build and runtime logs. If a release fails its health check, Egg can restore the previous release.

Egg runs the dashboard and the deployment worker. Your application runs on the target you connected, not on the machine running the dashboard. Choose GitHub Actions or a build on the target; target builds run under CPU and memory limits.

## After the first deploy

| If you need to… | Use… |
| --- | --- |
| Inspect a release | Build logs, searchable runtime logs, service health, and rollback |
| Review a branch before shipping | Branch previews and previews for same-repository pull requests. Fork PRs are not built. |
| Operate a running app | Domains, environment variables, restarts, scheduled jobs, and uptime alerts |
| Add a database | Postgres or Redis on your own server, with a generated password, daily dumps and restore. Needs Docker Compose; not yet run against a real container |
| Run an app without a Git repository | Container image apps from a registry. Needs Docker Compose; not yet run against a real container |
| Check what users are seeing | Opt-in page analytics and a public project status page |
| Work from a terminal or script | The [Egg CLI](docs/developers/cli.md), typed SDK, or REST API |

![Egg projects view showing deployment activity and container usage](docs/images/projects.png)

Domain mapping on Nest still involves a step in the Nest dashboard. Egg shows the instructions and checks DNS. Egg was built for Nest; other Linux targets are described in the [self-hosting guide](docs/selfhost/README.md), but haven't been verified end to end. Docker workload availability depends on what the target supports.

## Run Egg locally

You'll need Git, Node.js **22.13 or newer**, and pnpm **11.20.0**. You don't need a Hack Club account to run the dashboard in local mode.

```bash
git clone https://github.com/jeremy341/egg.git
cd egg/web
pnpm install
pnpm run setup
pnpm dev
```

Open <http://localhost:3000>. Setup creates `web/.env.local` with local sign-in enabled and a recovery secret for the first visit. Keep that file private. For a trial without a Nest account, see the [stand-in target instructions](docs/selfhost/README.md). For a server install with Docker Compose and Caddy, use the same self-hosting guide.

## Connect an AI agent

Egg offers Model Context Protocol (MCP) endpoints at `/api/mcp` and `/api/mcp/compact`. They expose Egg operations through the same API registry as REST. An agent can inspect deployments and logs, or deploy and roll back when its token allows it. Give it the narrowest token it needs, and start with the read-only view for inspection. The [MCP setup guide](docs/mcp-setup.md) covers OAuth, personal tokens, and tool filters. The [agent API guide](docs/agent-setup.md) covers the API descriptions and rollout checks.

### Credit: Hack Club Orchard

[Hack Club Orchard](https://github.com/hackclub/orchard) inspired Egg's MCP and AI-agent features, especially its grouped tools, compact endpoint, scoped access, and deployment-inspection workflow. Thanks to the Orchard team and contributors. Read [Orchard's MCP docs](https://docs.orchard.hackclub.com/mcp/) for the original approach and [Egg's Orchard comparison](docs/design/orchard-comparison.md) for how the two map.

Egg isn't an Orchard distribution and doesn't require it to run. Orchard manages a Kubernetes-backed app platform; Egg focuses on deploying to an existing Nest container. Egg does not provision Orchard clusters or managed database services: its Postgres and Redis run on your own server.

## More documentation

- [Self-hosting, backups, upgrades, and troubleshooting](docs/selfhost/README.md)
- [Backend configuration, security, and API](docs/backend-setup.md)
- [Repo layout and development commands](web/README.md)
- [Design decisions](docs/decisions.md) and [Nest research](docs/nest-research.md)
- [Release readiness](docs/release-readiness.md), [changelog](CHANGELOG.md) and the [Orchard feature checklist](docs/design/orchard-feature-checklist.md)

## Security

What Egg can reach on your container, how it stores keys, what it limits and logs, and how to remove it is written up on the site's `/security` page. To report a vulnerability, use the repository's private security advisory form (Security tab, "Report a vulnerability"), not a public issue.

## License

Egg is released under the [MIT License](LICENSE). Copyright (c) 2026 jeremy341.

Egg was inspired by [Hack Club Orchard](https://github.com/hackclub/orchard), which is licensed separately under the AGPL-3.0. Orchard is credited as inspiration only. Third-party dependencies keep their own licenses.
