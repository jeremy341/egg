# Least-privilege SSH: audit of remote command paths

Status: audit and one hardening change, 2026-12-19. Roadmap item 7 ("Less SSH authority") in
`docs/planning/08-roadmap-status.md` stays **open**. This document records what each remote
command needs, so the owner can decide what a restricted account would require. It does not
change how the stored key is created, which account it logs in as, or any sudoers or account
provisioning.

## Summary

- **Every remote command runs as the account behind the stored key, which is root.** The
  container checklist (`docs/planning/09-real-container-verification.md`, intro and section 8)
  says so, and `web/src/server/terminal.ts:12` and `:167` state that the browser shell runs as
  root.
- **Generated app and job units do not set `User=`.** A search of `web/src/server` (non-test)
  finds no `User=`, `Group=`, `DynamicUser=` or `ProtectSystem=` directive. systemd runs every
  Egg unit, including the app and scheduled jobs, as root. This matters even if the SSH account
  were narrowed: a restricted deploy user would still hand root to the user's own code. Setting
  `User=` is a behaviour change (file ownership, ports below 1024, Docker access, log access),
  so it is a follow-up for the owner, not something this audit changed.
- **Most commands are root-only for one reason:** they change system units under
  `/etc/systemd/system` (`UNIT_DIR`, default in `web/src/server/config.ts:129` and
  `web/src/server/deploy/layout.ts:5`) or they control the system manager (`systemctl
  start|stop|restart|enable|disable|daemon-reload|set-property|reset-failed`).
- **Docker commands are root-equivalent.** Access to the Docker socket is granted by membership
  in the `docker` group, which is effectively root. A restricted user therefore cannot run any
  `docker` line without rootless Docker or Podman.
- **Project folder work is file-only.** Releases, `incoming/`, `shared/`, and `env/` live under
  `$HOME/.egg/<slug>` (`web/src/server/deploy/layout.ts`). Those paths need no root if the
  account owns them.
- **Quoting is sound in the audited paths.** Every interpolation traced in the files below is
  either `shellQuote()`d (`web/src/server/ssh/connection.ts:409`), validated by a strict regex
  (`SLUG`, `DOCKER_NAME`, `JOB_ID`, `JOB_RUN_ID`, `UUID_RE`, `RELEASE_ID`), or a constant. One
  spot was defence-in-depth only and is fixed (see "Change made").

## Options for a restricted deploy user (not implemented; owner decision)

| Option | What it would take | Limits |
| --- | --- | --- |
| systemd **user** units under a deploy account | Write units to `~/.config/systemd/user`, use `systemctl --user`, enable lingering (`loginctl enable-linger`), and move cgroup limits to user delegation. | Large change to every unit path, the build scope, jobs and the Container page. Ports below 1024 and Docker still need separate handling. |
| **sudoers allowlist** | Allow specific `systemctl` verbs on `egg-*` units, plus a fixed helper for unit files. | A wildcard `systemctl restart egg-*` accepts any suffix. Writing unit files is root by design, so the helper must validate the file path and content, which is the same trust problem again. |
| **Root-owned helper** script | One root-run helper that takes a validated unit name, a validated marker and a content file, and nothing else. | Smallest surface, but it is new root code that must be reviewed and installed on the container, which is account provisioning. Not done here. |
| **Docker** | Rootless Docker or Podman for the deploy account. | Changes the image build, `docker create`, `docker rename`, Compose and teardown paths in `web/src/server/deploy/remote.ts` and `container-build.ts`. |
| **Unit `User=`** | Add `User=<account>` to generated app and job units. | Needs file ownership changes for release folders, ports below 1024 and log access checks. Behaviour change for existing apps. |

Recommendation for the owner: decide on `User=` for app and job units first, because it
reduces what an app can reach even while the SSH account stays root. The helper option is the
smallest way to narrow the SSH account later.

## Audit: remote command paths

"Root" means the command changes system units, the system manager or Docker. "Read" means a
query that does not change state. "File" means it works only in the Egg folder under `$HOME`.
Line numbers are from the checkout on 2026-12-19.

### Deploy and unit lifecycle: `web/src/server/deploy/remote.ts`

| Location | Command | Root? | Restricted-user option |
| --- | --- | --- | --- |
| `remote.ts:172-178` `installUnit` | `systemctl daemon-reload`, `systemctl enable <unit>` | Root | Needs root or a polkit rule, or a helper. |
| `remote.ts:181-187` `restoreUnit` | `rm -f <unit>`, `systemctl disable`, `printf > <unit>`, `daemon-reload` | Root | Helper only. |
| `remote.ts:190-253` `activateProduction` | Writes the unit, `daemon-reload`, `systemctl restart <unit>`, rollback restart. Switches `current` symlink and `current.env` (file). | Root (unit and restart) | Symlink steps are file-only; unit and restart need the helper. |
| `remote.ts:255-257` `startUnit` | `systemctl restart <unit>` | Root | Helper or polkit. |
| `remote.ts:260-281` `healthCheck` | `systemctl is-active`, `curl` on localhost | Read | Yes, no privilege needed. |
| `remote.ts:284-292` `workerHealthCheck` | `systemctl show -p NRestarts`, `is-active` | Read | Yes. |
| `remote.ts:298-305` `journalTail` | `journalctl -u <unit>` | Read; needs `systemd-journal` or `adm` group, or root | Group membership, not root. |
| `remote.ts:309-375` `pruneReleases` | Removes release folders and env files (file); `docker rmi` when `dockerImages` is set (`:368`) | File, plus Docker for images | File part: yes. Docker part: no. |
| `remote.ts:378-405` `removePreview` | `removeOwnUnit`, `docker rm -f`, `docker rmi` (`:396-397`), file removal of the release | Root (unit), Docker | File part: yes. |
| `remote.ts:409-431` `removeOwnUnit` | `systemctl stop`, `is-active`, `disable`, `rm -f <unit>`, `daemon-reload`, `reset-failed` style checks | Root | Helper only. |
| `remote.ts:434-458` `removeProject` | `rm -rf` of the project folder (`:449-450`), `removeOwnUnit` (`:453`), `dockerTeardownLines` (`:455`) | Root (unit), Docker, file | File part: yes. |
| `remote.ts:461-486` `cleanupOwnedProject` | Ownership checks (`:467-476`), `systemctl stop/disable/rm/daemon-reload` (`:479`, `:481`), Docker teardown (`:483`), `rm -rf` of releases, env and `current` (`:484`) | Root (units), Docker, file | File part: yes. |
| `remote.ts:493-542` `serviceStatus` | `systemctl is-active`, `show`, `curl`, `journalctl -n 40` on failed units (`:537`) | Read | Yes, except the journal needs group membership. |
| `remote.ts:579-592` `dockerUnitFile` | Writes the unit that runs `docker start -a` (written via `installUnit`/`activateProduction`) | Root | Helper only. |
| `remote.ts:595-647` `dockerCreateCommand` | Builds a `docker create` argument list (not run here; run by `dockerActivationScript`) | Docker | Docker. |
| `remote.ts:650-663` `dockerUpdateLimitsCommand` | `docker update` | Docker | Docker. |
| `remote.ts:666-689` `dockerActivationScript` | `docker create`, `docker rm -f` (`:681`), `docker rename` (`:682`), `systemctl restart` (`:686`) | Docker and root | Neither. |
| `remote.ts:692-701` `dockerComposeUpScript` | `docker compose up -d` (`:697`) | Docker | Docker. |
| `remote.ts:704-719` `dockerComposeConfigScript` | `docker compose config` (`:712-713`), writes resolved files (`chmod 600`) | Docker (read) | Docker. |
| `remote.ts:723-730` `dockerAuthConfigScript` | Writes a `umask 077` Docker config for registry credentials | File | Yes. |
| `remote.ts:733-741` `dockerDiscardRelease` | `docker rm -f`, `docker rmi` (`:738-739`) | Docker | Docker. |
| `remote.ts:744-756` `dockerTeardownLines` | `docker ps`, `docker rm -f`, `docker images`, `docker rmi`, `docker network rm` (`:749-752`). Volumes are kept. | Docker | Docker. |

### Lifecycle and recovery

| Location | Command | Root? | Restricted-user option |
| --- | --- | --- | --- |
| `web/src/server/deploy/lifecycle.ts:30` | `systemctl stop <unit>` (Stop action) | Root | Helper or polkit. |
| `web/src/server/deploy/lifecycle.ts:50` | `systemctl set-property <unit> CPUQuota=… MemoryMax=…` (runtime limits) | Root | Helper or polkit. |
| `web/src/server/deploy/lifecycle.ts:111` | `docker volume ls --format` (read) | Docker | Docker. |
| `web/src/server/operator-recovery.ts:24-36` | `systemctl list-units 'egg-build-*.scope'`, `show`, `stop` on build scopes | Root | Helper or polkit. |
| `web/src/server/operator-recovery.ts:47-50` | `systemctl stop <unit>`, `docker rm -f`, `docker compose down` | Root and Docker | Neither. |

### Build path: `web/src/server/deploy/container-build.ts` and `pipeline.ts`

| Location | Command | Root? | Restricted-user option |
| --- | --- | --- | --- |
| `container-build.ts:103` | `systemd-run` builds a transient scope with `MemoryMax` and `OOMScoreAdjust` | Probably root for system-manager properties (not verified on a real container) | Unknown until tested. |
| `container-build.ts:189-204` | Archive checksum, `rm -f`, `rm -rf` of the build folder | File | Yes. |
| `container-build.ts:235` | `docker build` (Docker mode) | Docker | Docker. |
| `container-build.ts:257` | `docker info` (read) | Docker | Docker. |
| `container-build.ts:263-264` | `systemctl stop <scope>`, `systemctl show -p ControlGroup`, `/sys/fs/cgroup` reads | Root (stop) | Helper or polkit. |
| `container-build.ts:435`, `:450-451`, `:459` | `systemctl stop`, `reset-failed`, `is-active` on the build scope | Root (stop and reset) | Helper or polkit. |
| `container-build.ts:475-478`, `:497` | `rm -f`/`rm -rf` of build files in the Egg folder | File | Yes. |
| `container-build.ts:510-519` | `systemctl list-units`, `stop`, `reset-failed` on `egg-build-*` | Root | Helper or polkit. |
| `pipeline.ts:824` | `command -v docker` (read) | Read | Yes. |
| `pipeline.ts:915`, `:922` | `docker compose pull`, `docker tag` | Docker | Docker. |
| `pipeline.ts:928` | `rm -rf` of the registry credentials folder | File | Yes. |
| `pipeline.ts:939`, `:991`, `:1256`, `:1267`, `:1299` | `cat` of the unit file and Compose JSON (read) | Read (unit files are normally readable; verify on the container) | Likely yes. |
| `pipeline.ts:998`, `:1012-1084` | `installUnit`, activation and removal scripts (see `remote.ts` rows above) | Root | Helper only. |

### Scheduled jobs: `web/src/server/deploy/jobs-remote.ts`

| Location | Command | Root? | Restricted-user option |
| --- | --- | --- | --- |
| `jobs-remote.ts:60` | `docker exec -e PORT=… egg-<slug> sh -lc <command>` (Docker-mode job) | Docker | Docker. |
| `jobs-remote.ts:92-102` | Unit content: `ExecStart=/bin/bash -lc <command>`, no `User=` | The job runs as root | Needs `User=`. |
| `jobs-remote.ts:162-165` | `systemctl daemon-reload`, `enable --now` / `disable --now` on the timer | Root | Helper or polkit. |
| `jobs-remote.ts:210-220` | `systemctl show`, `start <service> --no-block` (Run now) | Root (start) | Helper or polkit. |
| `jobs-remote.ts:242-264` | `systemctl --version`, `journalctl --identifier …`, `--unit …` (output) | Read; journal needs group membership | Group membership. |
| `jobs-remote.ts:276-296` | `systemctl show`, `systemctl stop <service> --no-block` (cancel run), `journalctl` | Root (stop) | Helper or polkit. |
| `jobs-remote.ts:311-313` | `systemctl show` of service and timer (read) | Read | Yes. |

### Probes, inventory and adoption

| Location | Command | Root? | Restricted-user option |
| --- | --- | --- | --- |
| `web/src/server/deploy/container-probe.ts:36-54` | `command -v`, `python3 -m venv --help`, `df`, `/proc/meminfo`, `/sys/fs/cgroup`, and `systemd-run --scope --property=MemoryMax=64M -- true` (`:46`) | Read, except `systemd-run` (creates a transient unit; root not verified) | Read parts: yes. `systemd-run` part: verify. |
| `web/src/server/deploy/container-probe.ts:280-323` | Text only: `sudo apt install …` advice for the operator | Not executed | n/a |
| `web/src/server/ssh/probe.ts:48-50` | `df`, `systemctl is-system-running` | Read | Yes. |
| `web/src/server/ssh/adoption-probe.ts:93`, `:98` | `systemctl is-active`, `show` | Read | Yes. |
| `web/src/server/ssh/adoption-probe.ts:132-146` | Reads `/etc/systemd/system/*.service` and lists ports with `ss`/`netstat` | Read. `ss -p` shows process names for other users only as root. | Partly: process names may be missing. |
| `web/src/server/ssh/inventory-probe.ts:117`, `:130` | `systemctl list-unit-files`, `show` | Read | Yes. |
| `web/src/server/ssh/inventory-probe.ts:314-318` | `systemctl stop`, `disable`, `rm -f <unit>`, `daemon-reload`, `reset-failed` (Remove service) | Root | Helper only. |
| `web/src/server/ssh/inventory-probe.ts:331-339` | `rm -rf -- "$dir"` for a folder under `$HOME/.egg`, after ownership checks | File | Yes, if the account owns the folder. |
| `web/src/server/adoption-import.ts:34-81` | `systemctl show`, `cat`, `is-active`, `sha256sum` of the existing unit | Read | Yes. |
| `web/src/server/adoption-import.ts:201` | `rm -f`/`rm -rf` of a copy target under the Egg folder | File | Yes. |
| `web/src/server/adoption-import.ts:299-311` | `systemctl stop` (via probe), `daemon-reload`, `enable`, `disable` | Root | Helper only. |
| `web/src/server/adoption-import.ts:332-337` | `systemctl stop`, `enable`, `rm -f` of the runtime link | Root (units), file | Helper for units. |

### Files and terminal

| Location | Command | Root? | Restricted-user option |
| --- | --- | --- | --- |
| `web/src/server/files.ts:77`, `:98`, `:111`, `:126-170` | `printf $HOME`, `head`, `base64`, `mv`, `rm`, `find -exec rm` under the project tree | File | Yes, if the account owns the project folder. |
| `web/src/server/terminal.ts:12`, `:167` | Interactive shell, documented as root | Root by design | Policy decision, not a command. |

### Not remote command paths

- `web/src/server/cleanup.ts`: no shell strings of its own. It calls the `remote.ts` helpers
  (`cleanupOwnedProject`, `removeProject`) listed above.
- `web/src/server/backups.ts` and `deploy/backup.sh`: they back up Egg's own database on the
  Egg host and call a local hook. They do not reach a Nest container over SSH.
- `web/src/server/ssh/connection.ts`: transport only. Its `exec` and `script` run the strings
  above. `shellQuote` is at `:409`.

## Change made

`web/src/server/deploy/remote.ts`, `dockerTeardownLines`: the Compose label filter, the two
`grep -E` patterns and the `network rm` name were interpolated without shell quoting. The name
is already validated by `DOCKER_NAME`, so this was not an injection path. It is now quoted and
its dots are regex-escaped, so `egg-app.x` cannot match `egg-appXx`. Covered by
`web/src/server/deploy/remote-teardown-quoting.test.ts`.

No command was moved from root to a restricted user, because that needs the owner's decision
on the options above.

## Follow-ups for the owner

1. Decide whether app and job units get `User=` (and what account), since that is the
   biggest reduction in root exposure for app code.
2. Choose between a root-owned helper and systemd user units for the unit and restart paths.
3. Decide whether to move Docker to rootless Docker or Podman.
4. Run the `systemd-run --scope` preflight (`container-probe.ts:46`) and a restricted account on
   a real container before claiming any of this works. None of it was run here.
