# Staging environments and multi-resource templates

**Status: NOT IMPLEMENTED.** This note is a design proposal for roadmap item 10 in `docs/planning/08-roadmap-status.md` and the Orchard rows "Templates" and "Environments" in `docs/design/orchard-feature-checklist.md`. Nothing here changes the schema, the API or the deploy path. Written 2026-12-19 against `feat/selfhost-independent-signin`.

## What exists today

- **Starter catalog.** `web/src/server/templates.ts` lists curated starters, each one a public HTTPS repository with a runtime and a command set. `web/src/server/api-v1-templates.ts` serves them. Creating a template project creates one native Egg project. A starter describes one app, so it cannot provision a database, a second service or a domain.
- **Preview targets.** `deployments.env` is `production` or `preview` (`web/src/server/db/schema.ts`). Pull-request previews are preview deployments with their own `prNumber`, release id and scoped Nest unit. They already run beside production with separate names. They are the closest thing to a staging environment, and they have no names of their own that a user can choose.
- **Variables.** `env_vars.target` and `shared_env_vars.target` accept `all`, `production` or `preview`. A variable can differ between production and previews, but there is no third target.
- **Comparison.** `web/src/components/deployment-compare.tsx` compares two deployments side by side. It works for any two releases, so it already serves "what is different in staging".

## Why a full staging environment is not a small change

A staging environment in the Orchard sense is a named target with its own namespace, variables, domain and lifecycle. In Egg that would mean:

1. A new `environments` table keyed by project, with a name, a unique Nest scope and a default flag. Every deployment, domain, variable and log row would need an `environmentId`, and existing rows would need a backfill from `env` and `production`.
2. Unit names, Docker container names and Compose project names all derive from the project slug and the server discriminator (`web/src/server/deploy/layout.ts`). A second environment would need its own derived names, or the systemd and Docker identifiers would collide.
3. Domains: each environment needs its own hostname and ingress rule. Egg's domain verification and Caddy wiring assume one active address per project.
4. Limits, the lifecycle controls and the recovery flow all assume exactly one production deployment per project (`ownedProduction` in `web/src/server/deploy/lifecycle.ts`). Each would need to take an environment.

That is a schema migration, a deploy-path change and a rework of access checks. It is outside a dashboard-screens task and needs its own review. It is therefore not started here.

## Proposed design

**Phase 1: name the existing targets (no schema change).** Show "Production" and "Preview #N" as environments on the project page, reusing the existing `env` column and `prNumber`. Add a read-only comparison from the production release to the latest preview. This gives users the staging view they already have without new infrastructure.

**Phase 2: environment rows (schema change, needs approval).** Add `environments(id, projectId, name, slug, isDefault, createdAt)` with a unique `(projectId, slug)` index. Backfill one `production` row per project. Add a nullable `environmentId` to `deployments`, `domains` and `env_vars`, and move the unit and container naming to `environment.slug` so the existing production names stay unchanged. Each step is a forward-only migration with a test that a fresh database and an upgraded one agree.

**Phase 3: multi-resource templates.** A template becomes a list of resources (`web`, `worker`, `postgres` from a managed offering, a `domain`). Egg can only provision resources it already owns: web and worker services, domains and environment variables. A managed database, a gateway or a game server stays out of scope, as the Orchard checklist already records. The template file is validated with the same zod pattern as `appTemplateSchema`, and creating it is one transaction that writes every resource or none.

## Decisions for the coordinator

- Whether Phase 1 (labels and comparison only) is worth shipping before any schema work.
- Whether Phase 2 waits until the Nest-side deploy restriction in roadmap item 7 is settled, since each extra environment is another root-level unit.
- Whether multi-resource templates are wanted at all, given that most of their value needs infrastructure Egg does not own.
