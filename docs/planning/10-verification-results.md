# Verification results: automated coverage and what was run

Date: 2026-12-19. Scope: the checklist in `09-real-container-verification.md`, sections 1 to 8,
and the server test coverage that relates to it. This is a matrix, not a container run. No real
Nest container was used, and no SSH connection was made to any host.

Read the status column carefully:

- **PASSED (run here)**: I ran the named test file in this session and saw it pass, with the
  command given in "Commands run" below.
- **FAILED (run here)**: the file ran and at least one test failed. The cause is given.
- **NOT RUN**: no run in this session covers it. Either no automated test exists for it, or I
  did not run the file that does.
- **Needs container**: the real behaviour (systemd, Docker, Caddy, DNS, a real alert channel)
  can only be checked on a Nest container. No automated test replaces that.

"Test file passed" means the file was part of a run that reported it as passed. The vitest
reporter prints per-test lines only for failures, so for a passing file I can state the file
result, not each test name.

## Commands run

All commands were run from `web/`. Output was captured to the scratchpad. Counts are copied from
the vitest summary lines.

| # | Command | Result |
| --- | --- | --- |
| C1 | `npx --yes pnpm@11.20.0 test src/server/deploy/remote-teardown-quoting.test.ts src/server/deploy/remote.test.ts` | Test Files 2 passed (2); Tests 8 passed (8); exit 0 |
| C2 | `npx --yes pnpm@11.20.0 test` with 25 files: `src/server/ssh/ssh.test.ts src/server/ssh/inventory-probe.test.ts src/server/ssh/shell.test.ts src/server/ssh/stream-bounds.test.ts src/server/ssh-keys.test.ts src/server/ssh-call-route-limits.test.ts src/server/slow-ssh-limits.test.ts src/server/adoption.test.ts src/server/adoption-import.test.ts src/server/adoption-guard.test.ts src/server/host-key-route.test.ts src/server/deploy/remote-removal.test.ts src/server/deploy/unit-ownership.test.ts src/server/deploy/jobs-remote-ownership.test.ts src/server/deploy/remote.test.ts src/server/deploy/remote-teardown-quoting.test.ts src/server/deploy/adoption-deploy.test.ts src/server/deploy/lifecycle.test.ts src/server/scheduled-jobs.test.ts src/server/operator-recovery.test.ts src/server/deploy/pipeline.test.ts src/server/deploy/container-pipeline.test.ts src/server/deploy/container-build.test.ts src/server/cleanup.test.ts src/server/project-delete.test.ts` (default 20 s per-test timeout) | Test Files 4 failed | 21 passed (25); Tests 17 failed | 315 passed (332); exit 1 |
| C3 | Solo runs of the four failing files, default timeout: `adoption-deploy.test.ts`; `project-delete.test.ts`; `scheduled-jobs.test.ts`; `pipeline.test.ts` | adoption-deploy 8/8 passed. project-delete 4 failed, 4 passed (8). scheduled-jobs 9 failed, 14 passed (23). pipeline 7 failed, 14 passed (21) |
| C4 | Same four files with `--testTimeout=120000` | scheduled-jobs 23/23 passed. project-delete 8/8 passed. pipeline 16 passed, 5 failed (21). adoption-deploy was not rerun with this flag (8/8 solo in C3) |
| C5 | `npx --yes pnpm@11.20.0 test` with 20 files (deploy-timeline, docker-activation, docker-target, compose, alerts, monitor, permissions-routes, terminal, terminal-routes, files, service-status, capabilities, capabilities-route, api-v1-containers, container-pipeline, container-build, lifecycle, jobs-remote-ownership, unit-ownership, start-unit) with `--testTimeout=120000` | Test Files 20 passed (20); Tests 410 passed (410); exit 0 |
| C6 | `npx --yes pnpm@11.20.0 typecheck` (runs `next typegen && tsc --noEmit`) | exit 0; no `error TS` lines; "Types generated successfully" |

Process notes, so the numbers can be read correctly:

- A first attempt used `pnpm test -- <path>`. The `--` is passed to vitest literally and the file
  filter is ignored, so the whole suite started. I stopped it and did not use its results. Use
  `pnpm test <path>` without `--`.
- Other agents ran tests in this same checkout at the same time. The machine was heavily loaded.
  Several failures are 20,000 ms timeouts in setup, and the cascades after them, which disappear
  with a longer timeout (C3 and C4).
- Port 20000 is used by a Windows process: `wslrelay.exe` (owner of `127.0.0.1:20000`, checked
  during C3). `pipeline.test.ts` expects preview ports at or above 20000, so preview tests fail
  on this host with "Port 20000 is already in use". This is host-specific. It is not a product
  defect, but it means preview tests cannot pass on this machine as configured.
- Default timeout: vitest's per-test timeout is 20 s here. Under load, the first deploy in
  `pipeline.test.ts`, `scheduled-jobs.test.ts` and `project-delete.test.ts` exceeds it, and the
  following tests fail on `undefined` values. I did not change the test configuration.

## Files covered by the passing runs

From C2, these 21 files passed at the default timeout: ssh.test.ts, inventory-probe.test.ts,
shell.test.ts, stream-bounds.test.ts, ssh-keys.test.ts, ssh-call-route-limits.test.ts,
slow-ssh-limits.test.ts, adoption.test.ts, adoption-import.test.ts, adoption-guard.test.ts,
host-key-route.test.ts, deploy/remote-removal.test.ts, deploy/unit-ownership.test.ts,
deploy/jobs-remote-ownership.test.ts, deploy/remote.test.ts, deploy/remote-teardown-quoting.test.ts,
deploy/lifecycle.test.ts, operator-recovery.test.ts, deploy/container-pipeline.test.ts,
deploy/container-build.test.ts, cleanup.test.ts.

The four that failed in C2 are described in C3 and C4.

## Section 1: native web deployment

| Checklist item | Automated coverage | Status |
| --- | --- | --- |
| Timeline stage order and "Waiting for the app to answer on port" text | `web/src/lib/deploy-timeline.test.ts` | PASSED (run here, C5). Real stage timings need a container. |
| Build Logs panel: streaming, line count, "Find in logs", success/failure mark | No test found (`components/build-logs.tsx` is not exercised) | NOT RUN. Needs browser and container. |
| Unit has `Environment=PORT` and `HOST=0.0.0.0`; app answers on its port | `web/src/server/deploy/pipeline.test.ts` ("writes the service file…", lines 156-157) | PASSED (run here, C4 with 120 s timeout; this test was not in the failing list). The real `curl` check needs a container. |
| Health check accepts 2xx/3xx/4xx | `remote.test.ts` (health script) | Text-level only. Needs container for a real answer. |
| Instant rollback: Timeline and "Rollback complete. Database changes are not reversed." | `web/src/server/deploy/pipeline.test.ts`, "rolls back to the first release without rebuilding" (the rollback log text is also in `deploy-timeline.test.ts`) | PASSED in C4 (pipeline 16/21 with the longer timeout). FAILED in C2/C3 at the default timeout. Needs container for real switching. |
| Domain add, CNAME/TXT block, DNS "Waiting for DNS" to "Active", "App check" | No DNS or Caddy test found | NOT RUN. Needs container and DNS. |

## Section 2: worker and bot path

| Checklist item | Automated coverage | Status |
| --- | --- | --- |
| Workload help text; port field hidden at creation; locked afterwards | No test found | NOT RUN (UI). |
| Timeline "Process check", "Checking that the worker stays active", "Worker is active", "The worker did not stay active…" | `web/src/lib/deploy-timeline.test.ts` ("Worker is active", "The worker did not stay active" are asserted; "Process check" is not found in the test) | PASSED (run here, C5) for the asserted strings. |
| Unit: `Restart=always`, `RestartSec=3`, `OOMScoreAdjust=-500`, no `PORT` | `pipeline.test.ts` asserts `Restart=always` (line 159, C4 pass). `remote.test.ts` asserts `OOMScoreAdjust` with CPU and memory ceilings (C1 pass). `RestartSec=3` is not asserted. No-`PORT` for workers is asserted in `web/src/server/deploy/workload-contract.test.ts:18`, which was NOT RUN. | PARTIAL. `systemctl is-active` on a real unit needs a container. |
| Worker process card: four readings, "Check now", "Restart" confirmation | No test found (UI) | NOT RUN. |
| Two monitor passes keep the uptime green; status page says running | `web/src/server/monitor.test.ts` | PASSED (run here, C5). The real process needs a container. |

## Section 3: crash and restart

| Checklist item | Automated coverage | Status |
| --- | --- | --- |
| `systemctl restart` brings the service back; Restarts climbs; `NRestarts` | Needs container. `web/src/server/service-status.test.ts` passed (C5); it was not checked whether it asserts `NRestarts` | Needs container for the real restart. |
| Restart-loop shows "Crashed" or "Starting" | `service-status.test.ts` (C5, passed); the label wording was not checked | Needs container for the real crash. |
| Down alert after two failed checks; "has stopped"; "is back up"; no repeat | `web/src/server/monitor.test.ts` (C5, passed). The exact titles are not asserted by a test that I found. | PASSED for the monitor logic (C5). Real crash needs a container. |
| Build OOM: "Building on your container, capped at <n> MB"; "The build needed more memory…" | `web/src/server/deploy/container-build.test.ts` checks `MemoryMax` (C5, passed). The message text is not asserted by any test I found. | PARTIAL. Real OOM kill needs a container. |
| OOM order: build scope at +500, app at -500; release untouched | `container-build.test.ts` and `container-pipeline.test.ts` assert `OOMScoreAdjust` (C5 and C2, passed) | PASSED for the text (run here). Kernel behaviour needs a container. |

## Section 4: scheduled jobs

| Checklist item | Automated coverage | Status |
| --- | --- | --- |
| "Added. It is armed on your container now." and the job list | `web/src/server/scheduled-jobs.test.ts` | PASSED in C4 (23/23 with the longer timeout). FAILED at the default timeout (C3, C2). |
| Schedule preview text; `OnCalendar` ending in UTC; `Persistent=false`; `AccuracySec=10s`; `TimeoutStartSec=1800`; `OOMScoreAdjust=500` | `scheduled-jobs.test.ts` asserts `Persistent=false` and `TimeoutStartSec=1800`; `web/src/lib/cron-schedule.test.ts` covers `OnCalendar` (NOT RUN here). `AccuracySec=10s` has no test. | Partly PASSED (C4). `cron-schedule.test.ts` NOT RUN. |
| Run now; "Succeeded"/"Failed (exit n)"; output; pause/resume | `scheduled-jobs.test.ts` ("runs a job on demand…", "reports a failing job…", "pauses, resumes and edits a job") | PASSED in C4. |
| Cap: "A project can have 5 jobs…" | `scheduled-jobs.test.ts` ("allows 5 jobs per project") passed in C4. The refusal wording is not asserted by a test that I found. | PARTIAL. Real timer behaviour needs a container. |
| 30-minute stop and systemd timer cap on the container | Needs container | Needs container. |

## Section 5: worker with an optional URL

| Checklist item | Automated coverage | Status |
| --- | --- | --- |
| "Listen port (optional)" field and help text; no listener without a port | No UI test found | NOT RUN. |
| Process listens on the port; Caddy routes it | None (Caddy not run) | NOT RUN. Needs container. |
| Slack-style POST reaches the worker and is logged | None | NOT RUN. Needs container. |
| Health model stays process-state | `deploy-timeline.test.ts` (C5, passed) for the labels | PARTIAL. Needs container for the listener test. |

## Section 6: Docker deployment modes

| Checklist item | Automated coverage | Status |
| --- | --- | --- |
| Mode pickers; " · unavailable" suffix; capability probe reasons | `web/src/server/capabilities.test.ts`, `capabilities-route.test.ts` (C5, passed) | PASSED for logic. The exact reason strings ("Docker engine is unavailable or inaccessible…", "Target capability probe returned…") are in `capabilities.ts` and are not asserted by a test I found. |
| Dockerfile build; unit `ExecStart` runs `docker start -a`; `Restart=always`; memory mapped | `web/src/server/deploy/docker-target.test.ts`, `docker-activation.test.ts`, `container-build.test.ts` (C5, passed) | PASSED for generated text. Needs a container with Docker for a real build. |
| Compose: the selected service is started and monitored | `web/src/server/deploy/compose.test.ts` (C5, passed) | PASSED for generated text. Needs container. |
| `docker kill` brings the container back; port mapping answers from outside | None (needs Docker) | NOT RUN. Needs container. |
| Rollback restarts the older image | `docker-activation.test.ts` (C5, passed) | PASSED for logic. Needs container. |
| Delete project: containers and images removed, volumes kept | `web/src/server/deploy/remote-teardown-quoting.test.ts` (new, C1 and C2, passed). `web/src/server/project-delete.test.ts` (C4, 8/8). | PASSED for the generated script. Needs container for real removal. |

## Section 7: alerts and notifications

| Checklist item | Automated coverage | Status |
| --- | --- | --- |
| Webhook URL shapes: "Only Discord and Slack incoming webhook URLs are supported." | `web/src/server/alerts.test.ts` (C5, passed) | PASSED. |
| "Saved. Send a test message…", "Sent. Check the channel.", "Test from Egg for…" | Strings in `project-automation.tsx` and docs; no test found. The test message itself needs a live webhook. | NOT RUN. Do not send to a real channel from here. |
| Deploy success and failure messages ("is live in production", "failed to deploy to production") | Strings are in docs and not found in any test file in this review | NOT RUN. Needs a real webhook. |
| Down/recovery alerts; down after the configured checks; one recovery | `web/src/server/monitor.test.ts` (C5, passed) | PASSED for logic. Real channel delivery needs a webhook. |
| Mute: "Alerts paused", "Not sent, paused", "Alerts resumed" | Strings in `project-automation.tsx`; no test found | NOT RUN. |

## Section 8: container housekeeping

| Checklist item | Automated coverage | Status |
| --- | --- | --- |
| Container page: disk line, Projects/Orphans/Other ports sections, states | `web/src/server/ssh/inventory-probe.test.ts` (C2, passed) covers the probe; the UI sections are not tested | PARTIAL. The page itself is NOT RUN. |
| Refresh; create and delete a project leaves no orphan | `inventory-probe.test.ts` (C2, passed) | PARTIAL. Needs container. |
| Permissions switches: Terminal, File changes, Removing leftovers; "The terminal is turned off…" | `web/src/server/permissions-routes.test.ts` (C5, passed) asserts "terminal is turned off" | PASSED for the server rules. Re-confirmation with a fresh sign-in was not checked. |
| Terminal runs as root; `systemctl status` works | `web/src/server/terminal.test.ts`, `terminal-routes.test.ts` (C5, passed) | PASSED for the session rules. A real root shell needs a container. |
| Files: `shared/` writable; `current/` read only; survives redeploy | `web/src/server/files.test.ts` (C5, passed) | PASSED for the file rules. The survival-across-redeploy check needs a container. |

## Server test coverage relevant to the remote path

| Test file | Run here | Result |
| --- | --- | --- |
| `src/server/deploy/remote-teardown-quoting.test.ts` (new) | C1, C2 | PASSED |
| `src/server/deploy/remote.test.ts` | C1, C2 | PASSED |
| `src/server/ssh/*.test.ts` (ssh, inventory-probe, shell, stream-bounds) | C2 | PASSED |
| `src/server/ssh-keys.test.ts`, `ssh-call-route-limits.test.ts`, `slow-ssh-limits.test.ts`, `host-key-route.test.ts` | C2 | PASSED |
| `src/server/adoption.test.ts`, `adoption-import.test.ts`, `adoption-guard.test.ts` | C2 | PASSED |
| `src/server/deploy/adoption-deploy.test.ts` | C2 (fail), C3 (8/8 solo) | Timing failure at default timeout; passes alone |
| `src/server/scheduled-jobs.test.ts` | C2 (2 fail), C3 (9 fail), C4 (23/23) | Timing failures at default timeout; passes with 120 s |
| `src/server/project-delete.test.ts` | C2 (1 fail), C3 (4 fail), C4 (8/8) | Timing failures at default timeout; passes with 120 s |
| `src/server/deploy/pipeline.test.ts` | C2 (13 fail), C3 (7 fail), C4 (16/21) | Five preview tests still fail with 120 s: one is "Port 20000 is already in use" (`wslrelay.exe`). The other four are preview tests and were not individually diagnosed. |
| `src/server/deploy/container-pipeline.test.ts`, `container-build.test.ts`, `lifecycle.test.ts`, `jobs-remote-ownership.test.ts`, `unit-ownership.test.ts`, `remote-removal.test.ts`, `start-unit.test.ts` (run here) | C2, C5 | PASSED |
| `src/server/operator-recovery.test.ts`, `cleanup.test.ts` | C2 | PASSED |
| Docker and monitor suites: `docker-activation`, `docker-target`, `compose`, `alerts`, `monitor`, `permissions-routes`, `terminal`, `terminal-routes`, `files`, `service-status`, `capabilities`, `capabilities-route`, `api-v1-containers` | C5 (with 120 s) | PASSED |
| `src/lib/cron-schedule.test.ts`, `src/server/notify` tests, `inventory.test.ts`, `api-v1-*` | Not run here | NOT RUN |

## Summary

- Automated tests cover the server logic behind most checklist sections. The UI wording, the
  real systemd, Docker, Caddy, DNS and alert-channel behaviour are not covered and need a
  container.
- The change to `web/src/server/deploy/remote.ts` passes its own new test and the existing
  `remote.test.ts`, and the SSH, adoption, deploy and Docker suites listed above, with the
  exceptions noted: timing failures at the default 20 s timeout, and five preview tests in
  `pipeline.test.ts` that fail on this host.
- Five preview tests in `pipeline.test.ts` fail on this Windows host. One cause is confirmed (port
  20000 is held by `wslrelay.exe`). The other four are not diagnosed.
- Nothing here is a container verification. Section 1 to 8 of `09-real-container-verification.md`
  is still to be run on a real Nest container and recorded in `docs/selfhost/README.md`.
