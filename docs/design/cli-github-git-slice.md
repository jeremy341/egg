# The GitHub-and-Git CLI slice

Written 2026-12-02. This is the Egg port of the slice of Orchard's CLI that covers GitHub and Git: discovering repositories and branches, pointing a project at a different source, asking what is live, and the Git-backed operations Egg already supports. Orchard's source is not public (see `orchard-comparison.md`), so nothing was copied from it or from the AGPL lookalike: every command here is built on Egg's own API, and only for what Egg supports.

## What was added

New public API endpoints, in `web/src/server/api-v1-github.ts` (one new file, wired into `ENDPOINTS` in `api-v1.ts`; the HTTP routes, the OpenAPI document and the MCP tools all follow that list):

- `GET /github/installations` (`list_github_installations`) — the GitHub App installations linked to the token owner, plus whether the App is configured and where to install it.
- `GET /github/installations/{installationId}/repositories` (`list_github_repos`) — the repositories one installation can read, newest push first.
- `GET /github/installations/{installationId}/branches?repo=owner/name` (`list_github_branches`) — the branches of one repository with each head commit.

All three need `projects:read` only: they are read-only discovery for creating and changing projects. The routes are `web/src/app/api/v1/github/…`, three `v1Route` wrappers.

New client methods in `web/src/lib/sdk/egg.ts`: `listGithubInstallations`, `listGithubRepos`, `listGithubBranches`, with the `GithubInstallation`, `GithubRepo` and `GithubBranch` types.

New CLI commands in `web/scripts/egg-cli.mjs`, each with a `--json` form:

| Command | Uses |
| --- | --- |
| `egg github installations` | `list_github_installations` |
| `egg github repos <installation>` | `list_github_repos` |
| `egg github branches <installation> <owner/name>` | `list_github_branches` |
| `egg projects status <slug>` | `get_project` + `get_status_page` |
| `egg projects create <name> --server --repo --runtime --port [--branch] [--slug]` | `create_project` |
| `egg projects branch <slug> <name>` | `update_project` (source reassignment) |
| `egg redeploy <deployment-id>` | `redeploy` |
| `egg cancel <deployment-id>` | `cancel_deployment` |
| `egg hook rotate <slug>` | `rotate_deploy_hook` |
| `egg hook revoke <slug>` | `revoke_deploy_hook` |

`docs/developers/cli.md` documents all of them.

## Source reassignment means the branch here

Egg deliberately cannot change a project's repository URL after creation (`updateProjectInput` in `projects.ts` omits `repoUrl`, `repoFullName`, `installationId`, `sourceProvider` and `providerConnectionId`, and the v1 body validator refuses unknown fields). So the CLI's source reassignment is `egg projects branch`, which changes the production branch through the existing `update_project`, and it says in its output that a different repository needs a new project. For a project linked through the GitHub App, Egg confirms the branch exists in the stored repository through that installation before saving it. Nothing was added to work around repository immutability.

## What "status" means here

`egg status` (servers) already existed. The project-level view is `egg projects status <slug>`: monitor up or down, the latest deployment's state, branch and commit, and whether the public status page is published with its URL. Both endpoints it needs existed already; no new API.

## Secrets and access checks

- The endpoints re-use `assertInstallationOwned` from `github/app.ts`, the same check the dashboard's GitHub pages make: an installation answers only to the Egg account that linked it, as a 403 with the same message. No new way around it was added.
- The installation access token is minted and spent inside the server (`installationToken`, `listInstallationRepos` and the new `listInstallationBranches`); it is never in any response. The App's private key, client secret and webhook secret are not touched.
- Repository, account and branch names come from GitHub, so all three endpoints keep the MCP untrusted-data framing (the default) and the CLI strips control characters with the existing `clean()`.
- `listInstallationBranches` validates the `owner/name` shape before it goes anywhere near a URL.
- Nothing sends an unauthenticated request to GitHub's shared API: both repository and branch listing go through the installation's own token, so the 60/hour IP budget the dashboard guards with `repoDetect` is not spent.

## Known follow-ups, out of this slice

- `web/src/lib/sdk/endpoint-coverage.test.ts` fails until its `CLIENT_CALLS` map has a line for each new endpoint (the test file was left untouched by instruction). The three lines it needs:

```ts
  list_github_installations: (n) => n.listGithubInstallations(),
  list_github_repos: (n) => n.listGithubRepos(1),
  list_github_branches: (n) => n.listGithubBranches(1, "o/r"),
```

- `egg github branches` lists only branches of repositories the linked installation can read. Branch discovery for a public repository with no installation was left out on purpose: it would spend the shared unauthenticated GitHub API budget, and the dashboard's detect flow already covers typing a branch by hand.
- `egg projects create` builds from a public https URL only, because the v1 `create_project` endpoint attaches no installation. Private-repository projects are still made in the dashboard, where the GitHub App link exists.
