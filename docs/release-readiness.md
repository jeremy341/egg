# Release readiness

**Checked:** 2026-12-19 on branch `feat/selfhost-independent-signin`, based on `97512361`, with uncommitted changes in the working tree (see [Working tree](#working-tree-caveats)).

**Verdict: not ready to release.** The production build now passes. The unit suite has 6 failures: 5 preview tests on a port held by another process on this machine (one cause confirmed, four not diagnosed), and 1 SDK test fixed after the last run. Nothing has run on a real Nest container, and several roadmap items are open. The release notes draft is [docs/release-notes/UNRELEASED.md](release-notes/UNRELEASED.md).

Companion documents: [roadmap status](planning/08-roadmap-status.md), [real container verification](planning/09-real-container-verification.md), [feature checklist](design/orchard-feature-checklist.md), and the [Nest test checklist](nest-test-checklist.md).

## 1. Verified by automated tests

Command (from `web/`): `npx --yes pnpm@11.20.0 test`. This runs `node scripts/run-tests.mjs run` (Vitest over `src/**/*.test.ts` and `scripts/**/*.test.ts`). Passing a path after `--` does not filter: that run is the full suite. For a single file use `npx --yes vitest run <path>`.

**Latest full run (2026-12-19, shared tree, after this pass):**

```
 Test Files  2 failed | 479 passed (481)
      Tests  6 failed | 5404 passed (5410)
```

The 6 failures:
- `src/server/deploy/pipeline.test.ts`, 5 preview tests. One logged cause is confirmed: "Port 20000 is already in use by MainThread. Egg will not stop it." A Windows process (`MainThread`, PID 34648, listening on `127.0.0.1:20000`) occupies that port, and Egg correctly refuses to stop a process it did not create. The other four failures are in the same preview path but were not diagnosed individually, so they are unverified until the port is free and they are rerun.
- `src/lib/sdk/egg.test.ts`, "redacts the token if an API error echoes it". **Fixed in this pass:** `web/src/lib/sdk/egg.ts` now replaces the client token in any API error message before it becomes an `EggError`. The file passes 16/16 on rerun. This full run predates that change.

**Earlier run (same day, before the agents' fixes):** 38 failures in 6 files, several of them 20-second timeouts under parallel agent load. That result is superseded by the run above.

Container behaviour is tested against a **mock SSH server with stand-in `systemctl` and `journalctl`**, not a real Nest container. The per-item coverage matrix is in [10-verification-results.md](planning/10-verification-results.md).

## 2. Verified on a real Nest container

**None.** No run of [real container verification](planning/09-real-container-verification.md) sections 1 to 8 has been recorded in `docs/selfhost/README.md`. Until those results exist, every container claim (native deploy, worker path, crash and restart, scheduled jobs, worker listen port, Docker modes, alerts, housekeeping) is unverified.

## 3. Open items

Roadmap item numbers refer to the review list in [roadmap status](planning/08-roadmap-status.md) (as of 2026-12-14; check it, since other uncommitted UI work may have changed some states).

| Roadmap item | State | What is left |
| --- | --- | --- |
| 1. Import a running app | API built; no dashboard flow calls it | Guided UI, then a real-container run |
| 3. Missed GitHub events | Server and API built; no button | Dashboard button calling the reconcile route |
| 7. Less SSH authority | Not started | Restricted deploy user or a Nest deploy API; the stored key is still root on the container |
| 8. Operator screen for stuck work | API built; no screen | Screen calling `/api/admin/recovery` |
| 9. Diagnostics and backup restore check | Partly built | No restore verification in `deploy/backup.sh`; the restore check is still to build |
| 10. Templates and staging | Templates are API only; staging missing | Template page; staging environments |
| 11. Lifecycle controls | API built | Dashboard controls, if wanted |

Other open items from the [feature checklist](design/orchard-feature-checklist.md):

- Attack-attempt findings (depends on Nest exposing proxy access logs).
- Usage and audit history at organization scope (Egg has no organization-wide usage aggregation).
- SSO federation (SAML/OIDC incoming), SCIM, and a Terraform or OpenTofu provider.
- BuildKit layer caching, volume sizing and attachment, and per-port TCP/UDP exposure.
- Documented operational limits in the self-host guide: Compose steps were not run end to end, and arbitrary Linux deploy targets are untested.

Items "Cannot copy" in the checklist (managed Postgres, Kubernetes, Helm, blue/green, game servers) are out of scope and are not release blockers.

## 4. Blockers

1. **Failing unit tests.** Five pipeline preview tests failed on this machine, one with a confirmed port-20000 conflict (section 1). Free the port or run them on a clean host, diagnose any that still fail, and record the result.
2. **No real-container run.** Sections 1 to 8 of the real container checklist must be run and recorded, including failures.
3. **SSH authority.** The stored container key is root. Roadmap item 7 is open, and this should be explicitly accepted or fixed before a public release.
4. **Uncommitted work in the tree.** Other agents' changes (for example `web/src/server/deploy/remote.ts`, several app pages and new components) are not committed. A release has to be built from a committed, reviewed state.
5. **Version and notes sign-off.** `web/package.json` still says `0.1.0`. The proposed `0.2.0` and the draft notes need an owner's decision.
6. **Upgrade path.** Migrations `0080` to `0085` need a tested upgrade from `origin/main` on a copy of real data, with a backup first.

## Working tree caveats

- This document was written while other agents had uncommitted edits in the same checkout. The test results above describe that tree, not a commit.
- The production build (`pnpm build`) was run on this tree and passes (exit 0). Typecheck and lint pass (0 lint errors; 47 existing warnings).
