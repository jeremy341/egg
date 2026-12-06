# Egg and Hack Club Orchard

Updated 2026-12-03. Orchard is Hack Club's open-source, self-hosted application platform. This note uses its official product and API references to compare behavior and identify adaptations for Egg.

## Sources and confidence

- **Official product reference:** [Orchard feature overview](https://docs.orchard.hackclub.com/start/features), updated 2026-12-01. It covers deployment, runtimes, databases, observability and security, teams, interfaces, grafts, and Greenhouse.
- **Official API and agent reference:** [Orchard MCP tools](https://docs.orchard.hackclub.com/reference/mcp-tools/) and [API reference](https://docs.orchard.hackclub.com/api). The MCP page lists 214 tools; Egg's parity manifest compares against a separate baseline of 217 entries.
- **Official source repository:** [hackclub/orchard](https://github.com/hackclub/orchard), public and licensed AGPL-3.0. This checklist compares product behavior and does not copy Orchard source code.
- **Operator-dependent features:** Orchard's docs say Greenhouse, S3-backed folder deploys, network policies, request metrics, SMTP, wildcard certificates, and stronger sandboxing need operator configuration.

The earlier 2026-11-13 note relied on a lookalike repository because the official source was not then found. That evidence is superseded by Orchard's official docs and repository above. Capabilities still vary by install mode and operator configuration; see the linked sources and the [feature-by-feature checklist](orchard-feature-checklist.md).

## Product boundary

Orchard provides a cluster-managed platform for projects and teams. Egg provides deployment and operations for one owner's projects on their existing Nest server. Managed PostgreSQL and replicas, Kubernetes scheduling, node pools, Greenhouse sandboxes, Terraform, and Tailscale need control-plane resources outside Egg's target. Egg's project templates and Score import are narrower project-creation tools, not replacements for those cluster features.

## Current API parity

| Status | Tools | Count |
| --- | --- | ---: |
| Present | Projects, deployments and lifecycle, GitHub configuration, environment variables and sets, domains, diagnostics, logs and rollout, scheduled jobs, notifications, resource usage, status collections, templates, Score import, and other supported API operations | 126 |
| Partial | Branch deploy, ingress, service restart, resource history and quota, hook rotation, activity, deployment cancellation, and related operations | 10 |
| Not applicable | Managed databases, cluster scheduling and node pools, sandboxes, and other control-plane features | 81 |
| Missing | No matching or nearby operation in the current registry | 0 |

These totals cover the 217 baseline entries in [`orchard-parity.json`](../../web/src/server/parity/orchard-parity.json); Egg also has 34 Egg-only tools. The registry assembled in [`api-v1.ts`](../../web/src/server/api-v1.ts) drives REST, OpenAPI, and MCP. [`orchard-parity.test.ts`](../../web/src/server/parity/orchard-parity.test.ts) checks the manifest totals, and the [feature comparison](../feature-comparison.md) documents its mapping groups.

## How they differ

| | Egg | Orchard (per official docs) |
| --- | --- | --- |
| Where apps run | A user's Nest container, reached over SSH | A self-hosted Kubernetes platform; the one-command installer creates a single-node k3s cluster, and Helm supports operator-managed clusters |
| Project inputs | GitHub projects, Dockerfile or Compose builds, prebuilt images, Score imports, and project templates | Source, Compose stacks, images, folders, templates, and Score files |
| How an app runs | Egg-managed systemd services, Docker, or restricted Compose workloads | Kubernetes workloads; builders and runtime features depend on install configuration |
| Build | On the Nest container or GitHub Actions for supported native projects | In-cluster builders, including BuildKit; available builders depend on install configuration |
| Who it is for | Nest users managing projects on their own container | Individuals and organizations sharing an Orchard instance, with roles and quotas |
| Database | Egg does not manage a database service; apps can run their own | Managed PostgreSQL with backups, point-in-time restore, forks, replicas, and upgrades |
| Scheduled work | systemd timers on a project container; one service serializes activations | Scheduled or on-demand multi-step jobs and pipelines |
| Access | Egg account, scoped API tokens, REST/OpenAPI/MCP, OAuth, and dashboard session | Organizations, project roles, API tokens, OAuth/MCP, SSO, and SCIM where configured |
| Extensions | Egg features ship with the application | Operator-installed grafts extend pages, API, and MCP; Greenhouse is an optional agent-workspace graft |

They overlap as app deployment platforms but use different control planes. Orchard runs on a Linux host or an operator-managed Kubernetes cluster. Egg manages workloads on the user's existing Nest container with systemd and Docker; it does not require the user to operate a Kubernetes cluster.

## What may be worth borrowing

- **A simulated runtime for demos.** A mock Nest driver could make container-dependent flows usable without an account.
- **Plain-language warnings.** Explain common systemd and Node failures in terms users can act on.
- **Build-time and run-time variable clarity.** Label when environment values become available.

These ideas fit Egg's single-server model. Cluster provisioning, managed PostgreSQL, organization-wide infrastructure controls, Terraform, and Tailscale integration do not.

## Use the checklist

The [Orchard feature checklist](orchard-feature-checklist.md) is the decision record for each important product capability. It distinguishes direct user-facing fits from Nest/systemd adaptations and features that need a control plane Egg does not have. These are product recommendations, not a request to copy Orchard's implementation, names, or Kubernetes assumptions.
