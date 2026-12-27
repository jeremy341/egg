#!/usr/bin/env node
// The Egg command line. Use Egg from a terminal or a script without writing HTTP calls.
//
//   EGG_TOKEN=egg_... EGG_URL=https://your-egg egg projects list
//
// It has no packages to install. Requests go through the typed client in
// src/lib/sdk/egg.ts, except archive uploads which need a raw gzip request. That file
// is TypeScript: Node 22.18 or newer runs it directly (Node 20 and 22 before that:
// `npx tsx scripts/egg-cli.mjs ...`).
//
// Exit codes: 0 done, 1 failed (the server said no, the network failed, a project was
// not found, a followed deployment failed), 2 wrong use (bad arguments, missing
// EGG_TOKEN or EGG_URL). The token is only ever sent as the bearer header: it is not
// printed, and if a server echoes it back, it is replaced by [hidden].

import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { doctorCommand } from "./doctor.mjs";
import { startEgg } from "./egg-start.mjs";
import { accountArchiveSize, diffLogLines, hidingValue, isEnvFile, isIgnoredPath, LOG_POLL_MS, MAX_ARCHIVE_BYTES, parseEggignore, waitOutRateLimit } from "../egg-cli-lib.mjs";

const FINAL_STATES = new Set(["ready", "error", "canceled"]);
const POLL_MS = 2000;
const RESTORE_HINT = "It is in Recently deleted: restore it from the dashboard within 30 days (build logs are not kept).";
// Node stops waiting for an answer, and Egg for a request body, after five minutes.
const UPLOAD_TIMEOUT_MS = 5 * 60_000;

// ---------------------------------------------------------------------- usage

export const USAGE = `Egg command line

Usage: egg <command> [options]

Run Egg on this computer (no token needed):
  egg start [--dev]                   Set up if needed, check this computer, start Egg, open the browser
  egg doctor                          Check that this computer can run Egg and print one fix per problem
  egg ui                              Open the terminal dashboard

Use a running Egg (needs EGG_TOKEN and EGG_URL):
  egg whoami                          Who the token belongs to, its scopes and expiry
  egg account show                    Show your account name and resource counts
  egg token show                      Show this token's name, scopes and expiry
  egg servers list                    List connected Nest containers
  egg servers show <server-id>        Show one container's connection metadata
  egg projects list                   List your projects
  egg projects show <slug>            Show one project
  egg projects search <text>          Find your projects by slug, name or repository
  egg projects create <name> ...      Create a project from a public repository (nothing deploys yet)
  egg projects update <slug> ...     Change a project's settings (they reach the app at the next deploy)
  egg projects delete <slug>         Delete a project (restorable for 30 days): --confirm <slug>
                                      types its exact name; --remove-from-server also stops it on the server
  egg projects status <slug>         Show its latest deployment and public status page
  egg projects branch <slug> <name>  Change the production branch; a different repo needs a new project
  egg deploy <slug> [--branch <name>] Queue a deployment (default: the production branch)
  egg up <project> [--include-env]    Deploy this folder; project is a slug or id. .env files stay
                                      behind unless you add --include-env
  egg upload <project>                Alias for egg up
  egg deployments list <slug>         List a project's deployments, newest first
  egg deployments rollout <id>        Explain a deployment's current Egg phase and next step
  egg deployments metrics <id> [--hours] Read release-attributed service metrics
  egg logs <deployment-id> [--follow] Print a deployment's build log; --follow waits for the end
  egg logs --follow <project-id>      Follow a project's runtime logs
  egg redeploy <deployment-id>       Build the same commit again
  egg cancel <deployment-id>         Cancel a deployment that is still running
  egg rollback <deployment-id>        Point production back at an earlier deployment
  egg env names <slug>                List environment variable names (never values)
  egg env set <slug> <KEY> <value>    Set one write-only project variable [--target]
  egg env rm <slug> <KEY> [--target]  Remove a project variable
  egg env pull <slug> [--out <file>]  Write every variable name as KEY=__PLACEHOLDER__ (never values)
                                      to a local file (default .env.example)
  egg env sets list                   List shared environment sets
  egg env sets show <name>            Show a set's variable names (never values)
  egg env sets create <name>          Create a shared set [--default]
  egg env sets rename <name> <new>    Rename a shared set
  egg env sets rm <name> --confirm <name>  Delete a set and its variables
  egg env sets default <name>          Make a set the default for new deployments
  egg env sets unset-default <name>    Leave the account without a default set
  egg env sets set <name> <KEY> <value>  Set one write-only shared variable [--target]
  egg env sets unset <name> <KEY>      Remove a shared variable [--target]
  egg domains list                    List your domains
  egg domains add <domain> --server --port [--project]
                                      Record a domain and print the DNS/Nest setup steps
  egg domains get <id-or-name>        Show a recorded domain
  egg domains update <id> [--port] [--project]
                                      Change its recorded destination
  egg domains delete <id> --confirm <domain>
                                      Remove a recorded domain after confirming its name
  egg domains verify <id-or-name>     Check DNS and the app response
  egg github installations            List GitHub App installations linked to Egg
  egg github repos <installation-id>  List repositories the installation can read
  egg github branches <installation-id> <owner/name>  List repository branches
  egg build credentials show <slug>   Read build credential status, never token values
  egg build credentials create <slug> --confirm <slug>
                                      Replace build credentials and show the four new tokens once
  egg build credentials revoke <slug> --confirm <slug>
                                      Revoke all build credentials
  egg hook rotate <slug>              Replace a deploy hook; its URL is shown once
  egg hook revoke <slug>              Revoke a project's deploy hook
  egg notify show <slug>              Show the notification channel (never its URL)
  egg notify test <slug>              Send a test notification
  egg alerts list <slug>              List recent alert events
  egg alerts rules <slug>             Show the alert thresholds and mute state
  egg jobs list <slug> [--status]     List saved jobs; --status reads their live timer state
  egg jobs get <slug> <job-id>        Show one saved job and its live status
  egg jobs create <slug> --name <name> --schedule <cron> [--command <command> | --step <command>...]
                                      Save a command or ordered steps as a scheduled job
  egg jobs update <slug> <job-id> [--name <name> --schedule <cron> --time-zone <zone>]
                                 [--command <command> | --step <command>...]
                                      Change a job; repeat --step to set ordered commands
                                      Change a saved job
  egg jobs pause <slug> <job-id>      Disable its timer
  egg jobs resume <slug> <job-id>     Enable its timer
  egg jobs status <slug>              Show saved jobs and current timer state
  egg jobs run <slug> <job-id>        Start a saved job and report its systemd run id
  egg jobs runs list <slug> <job-id>  List recent timer firings and manual runs
  egg jobs runs get <slug> <job-id> <run-id> Show one exact invocation
  egg jobs runs logs <slug> <job-id> <run-id> Read that invocation's output
  egg jobs runs cancel <slug> <job-id> <run-id> Stop that invocation, keeping its timer
  egg jobs logs <slug> <job-id>       Show the latest invocation's output
  egg jobs cancel <slug> <job-id>     Disable future timer runs; an active command continues
  egg status-page show <slug>         Show whether the public status page is published
  egg activity list [--kind] [--range] [--limit] [--cursor]
                                      Read account activity
  egg resources overview [--hours]    Read recent account resource samples
  egg resources project <slug> [--hours]
                                      Read recorded service memory and CPU
  egg resources server <server-id> [--hours]
                                      Read recorded container usage
  egg resources service <slug>        Measure one service now over SSH
  egg servers inventory <server-id>   Read-only view of services, ports and leftovers
  egg workloads list <slug>           List Compose-managed auxiliary containers
  egg workloads health <slug> <service> Read health for the primary or an auxiliary Compose service
  egg workloads logs <slug> <service> [--lines]
                                      Read bounded logs for one Compose service
  egg services list                   List deployable services (projects)
  egg services show <slug>            Show one service
  egg services create <name> ...      Create a service from a public repository
  egg services update <slug> ...      Change settings for the next deploy
  egg services delete <slug>          Delete a service; confirmation is required
  egg services port <slug> <port>     Change its listening port
  egg services domains <slug>         List domains recorded for a service
  egg services expose <slug> <domain> Record a domain and print setup steps
  egg services unexpose <slug> <domain> Remove Egg's record; Nest and DNS are unchanged
  egg services check <slug> <domain>  Check a service domain
  egg status                          CPU, memory and disk use of your servers

Project options (used with project/service create or update as listed):
  --server <id-or-host>   create: the server to put the project on. egg status lists yours
  --repo <url>            create: a public https repository, such as https://github.com/owner/name.git
  --runtime <name>        create and update: node, python, static, command, go, rust, ruby, php or java
  --slug <slug>           create: the project's slug. Defaults to the name
  --workload <kind>       create: web (default) or worker
  --mode <mode>           create and update: native (default), dockerfile or compose
  --build-location <where> create and update: container or github (GitHub projects, native mode only)
  --dockerfile <path>     create/update: Dockerfile path; empty clears it when switching modes
  --compose-file <path>   create/update: Compose file path; empty clears it when switching modes
  --compose-service <name> create/update: Compose service; empty clears it when switching modes
  --container-port <port|none> create/update: image port; none clears it
  --branch <name>         create and update: the production branch. With deploy: the branch to deploy
  --port <number>         The port the app listens on
  --root-dir <dir>        The folder inside the repository to build; empty means .
  --install <command>     Install command, one line; empty restores the runtime default
  --build <command>       Build command, one line; empty restores the runtime default
  --start <command>       Start command, one line; empty restores the runtime default
  --output-dir <dir>      Static sites: the folder of built files; empty clears it
  --health-path <path>    The uptime check path; empty restores /
  --auto-deploy <on|off>  Whether a push deploys
  --confirm <name>        destructive commands: type the exact project, domain or set name
  --remove-from-server    delete: also stop the service and delete its releases on the server
  --target <target>       Environment variable target: all, production, or preview
  --default               env sets create: make this set the default
  --project <slug>        domains add/update: attach the domain to a project
  --hours <number>        resources: history window, from 1 to 168 hours
  --kind <kind>           activity: filter by activity kind
  --range <range>         activity: filter by time range
  --limit <number>        activity: page size
  --cursor <cursor>       activity: continue from a prior page
  --lines <number>        workloads logs: number of recent lines, from 1 to 200
  --name <name>           jobs create/update: job name
  --schedule <cron>       jobs create/update: five-field cron schedule
  --time-zone <zone>      jobs create/update: named IANA time zone (default UTC)
  --command <command>     jobs create/update: one legacy one-line command
  --step <command>        jobs create/update: one ordered one-line step; repeat up to 20 times

Options:
  --json        Print the API answer as JSON instead of text
  --dev         With start: run the development server (next dev) instead of a production build
  -h, --help    Show this help

Environment:
  EGG_TOKEN     Your personal access token (starts with egg_). Never printed.
  EGG_URL       Your Egg address, such as https://deploy.example.com

Exit codes: 0 done, 1 failed, 2 wrong use.
`;

// -------------------------------------------------------------------- parsing

/** Which commands exist, how many arguments each takes, and which options only it accepts. */
const COMMANDS = {
  whoami: { args: [], options: [] },
  "account show": { args: [], options: [] },
  "token show": { args: [], options: [] },
  "servers list": { args: [], options: [] },
  "servers show": { args: ["a server id"], options: [] },
  "servers inventory": { args: ["a server id"], options: [] },
  "projects list": { args: [], options: [] },
  "projects show": { args: ["a project slug"], options: [] },
  "projects search": { args: ["text to find"], options: [] },
  "projects create": {
    args: ["a project name"],
    options: ["server", "repo", "runtime", "slug", "branch", "port", "workload", "mode", "build-location", "dockerfile", "compose-file", "compose-service", "container-port", "root-dir", "install", "build", "start", "output-dir", "health-path", "auto-deploy"],
  },
  "projects update": {
    args: ["a project slug"],
    options: ["branch", "runtime", "mode", "build-location", "dockerfile", "compose-file", "compose-service", "container-port", "port", "root-dir", "install", "build", "start", "output-dir", "health-path", "auto-deploy"],
  },
  "projects delete": { args: ["a project slug"], options: ["confirm", "remove-from-server"] },
  "projects status": { args: ["a project slug"], options: [] },
  "projects branch": { args: ["a project slug", "a branch name"], options: [] },
  deploy: { args: ["a project slug"], options: ["branch"] },
  up: { args: ["a project slug or id"], options: ["include-env"] },
  upload: { args: ["a project slug or id"], options: ["include-env"] },
  "deployments list": { args: ["a project slug"], options: [] },
  "deployments rollout": { args: ["a deployment id"], options: [] },
  "deployments metrics": { args: ["a deployment id"], options: ["hours"] },
  logs: { args: ["a deployment id"], options: ["follow"] },
  ui: { args: [], options: [] },
  redeploy: { args: ["a deployment id"], options: [] },
  cancel: { args: ["a deployment id"], options: [] },
  rollback: { args: ["a deployment id"], options: [] },
  "env names": { args: ["a project slug"], options: [] },
  "env set": { args: ["a project slug", "a variable name", "a value"], options: ["target"] },
  "env rm": { args: ["a project slug", "a variable name"], options: ["target"] },
  "env pull": { args: ["a project slug"], options: ["out"] },
  "env sets list": { args: [], options: [] },
  "env sets show": { args: ["a set name"], options: [] },
  "env sets create": { args: ["a set name"], options: ["default"] },
  "env sets rename": { args: ["a set name", "a new set name"], options: [] },
  "env sets rm": { args: ["a set name"], options: ["confirm"] },
  "env sets default": { args: ["a set name"], options: [] },
  "env sets unset-default": { args: ["a set name"], options: [] },
  "env sets set": { args: ["a set name", "a variable name", "a value"], options: ["target"] },
  "env sets unset": { args: ["a set name", "a variable name"], options: ["target"] },
  "domains add": { args: ["a domain"], options: ["server", "port", "project"] },
  "domains list": { args: [], options: [] },
  "domains get": { args: ["a domain id or name"], options: [] },
  "domains update": { args: ["a domain id or name"], options: ["port", "project"] },
  "domains delete": { args: ["a domain id or name"], options: ["confirm"] },
  "domains verify": { args: ["a domain id or name"], options: [] },
  "github installations": { args: [], options: [] },
  "github repos": { args: ["an installation id"], options: [] },
  "github branches": { args: ["an installation id", "an owner/name repository"], options: [] },
  "build credentials show": { args: ["a project slug"], options: [] },
  "build credentials create": { args: ["a project slug"], options: ["confirm"] },
  "build credentials revoke": { args: ["a project slug"], options: ["confirm"] },
  "hook rotate": { args: ["a project slug"], options: [] },
  "hook revoke": { args: ["a project slug"], options: [] },
  "notify show": { args: ["a project slug"], options: [] },
  "notify test": { args: ["a project slug"], options: [] },
  "alerts list": { args: ["a project slug"], options: [] },
  "alerts rules": { args: ["a project slug"], options: [] },
  "jobs list": { args: ["a project slug"], options: ["status"] },
  "jobs get": { args: ["a project slug", "a job id"], options: [] },
  "jobs create": { args: ["a project slug"], options: ["name", "schedule", "time-zone", "command", "step"] },
  "jobs update": { args: ["a project slug", "a job id"], options: ["name", "schedule", "time-zone", "command", "step"] },
  "jobs pause": { args: ["a project slug", "a job id"], options: [] },
  "jobs resume": { args: ["a project slug", "a job id"], options: [] },
  "jobs runs list": { args: ["a project slug", "a job id"], options: [] },
  "jobs runs get": { args: ["a project slug", "a job id", "a run id"], options: [] },
  "jobs runs logs": { args: ["a project slug", "a job id", "a run id"], options: [] },
  "jobs runs cancel": { args: ["a project slug", "a job id", "a run id"], options: [] },
  "status-page show": { args: ["a project slug"], options: [] },
  "jobs status": { args: ["a project slug"], options: [] },
  "jobs run": { args: ["a project slug", "a job id"], options: [] },
  "jobs logs": { args: ["a project slug", "a job id"], options: [] },
  "jobs cancel": { args: ["a project slug", "a job id"], options: [] },
  "activity list": { args: [], options: ["kind", "range", "limit", "cursor"] },
  "resources overview": { args: [], options: ["hours"] },
  "resources project": { args: ["a project slug"], options: ["hours"] },
  "resources server": { args: ["a server id"], options: ["hours"] },
  "resources service": { args: ["a project slug"], options: [] },
  "workloads list": { args: ["a project slug"], options: [] },
  "workloads health": { args: ["a project slug", "a Compose service name"], options: [] },
  "workloads logs": { args: ["a project slug", "a Compose service name"], options: ["lines"] },
  "services list": { args: [], options: [] },
  "services show": { args: ["a service slug"], options: [] },
  "services create": {
    args: ["a service name"],
    options: ["server", "repo", "runtime", "slug", "branch", "port", "workload", "mode", "build-location", "dockerfile", "compose-file", "compose-service", "container-port", "root-dir", "install", "build", "start", "output-dir", "health-path", "auto-deploy"],
  },
  "services update": { args: ["a service slug"], options: ["branch", "runtime", "mode", "build-location", "dockerfile", "compose-file", "compose-service", "container-port", "port", "root-dir", "install", "build", "start", "output-dir", "health-path", "auto-deploy"] },
  "services delete": { args: ["a service slug"], options: ["confirm", "remove-from-server"] },
  "services port": { args: ["a service slug", "a port"], options: [] },
  "services domains": { args: ["a service slug"], options: [] },
  "services expose": { args: ["a service slug", "a domain"], options: [] },
  "services unexpose": { args: ["a service slug", "a domain"], options: [] },
  "services check": { args: ["a service slug", "a domain"], options: [] },
  status: { args: [], options: [] },
  start: { args: [], options: ["dev"] },
  doctor: { args: [], options: [] },
};

export const LEGACY_COMMANDS = COMMANDS;

const GROUPS = ["projects", "deployments", "env", "domains", "github", "build", "hook", "notify", "alerts", "jobs", "activity", "resources", "services", "account", "token", "servers", "status-page", "workloads"];
const VALUE_OPTIONS = new Set([
  "branch", "confirm", "server", "repo", "runtime", "slug", "port", "workload", "mode",
  "root-dir", "install", "build", "start", "output-dir", "health-path", "auto-deploy", "target", "out",
  "build-location", "dockerfile", "compose-file", "compose-service", "container-port",
  "project", "hours", "kind", "range", "limit", "cursor", "name", "schedule", "time-zone", "command", "step", "lines",
]);
const EMPTY_ALLOWED_OPTIONS = new Set([
  "root-dir", "install", "build", "start", "output-dir", "health-path",
  "dockerfile", "compose-file", "compose-service", "container-port",
]);
const FLAG_OPTIONS = new Set(["json", "follow", "help", "dev", "remove-from-server", "default", "status", "include-env"]);
export const LEGACY_OPTION_TYPES = Object.fromEntries([
  ...[...VALUE_OPTIONS].map((name) => [name, "value"]),
  ...[...FLAG_OPTIONS].map((name) => [name, "flag"]),
  ["token", "value"],
  ["url", "value"],
]);
/** Every option at least one command accepts, so the others can reject it. */
const COMMAND_OPTIONS = [...new Set(Object.values(COMMANDS).flatMap((s) => s.options))];
/** --auto-deploy is stored as flags.autoDeploy, and so on. */
const camel = (name) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
/** Commands that run on this computer and never talk to a server, so they need no token. */
const LOCAL_COMMANDS = new Set(["start", "doctor", "ui"]);

const fail = (message) => ({ ok: false, message });

/**
 * Turn the arguments into `{ ok: true, command, args, flags }`, or `{ ok: false, message }`.
 * Options may come before or after the command. `--branch=x` and `--branch x` both work.
 */
export function parseCli(argv) {
  const flags = { json: false, follow: false, help: false };
  const words = [];
  let optionsEnded = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (optionsEnded || !token.startsWith("-") || token === "-") {
      words.push(token);
      continue;
    }
    if (token === "--") {
      optionsEnded = true;
      continue;
    }
    const name = token === "-h" ? "help" : token.replace(/^--/, "").split("=")[0];
    if (!token.startsWith("--") && token !== "-h") return fail(`Unknown option ${token}.`);
    if (VALUE_OPTIONS.has(name)) {
      const inline = token.includes("=") ? token.slice(token.indexOf("=") + 1) : undefined;
      const value = inline ?? argv[++i];
      if (value === undefined || (value === "" && !EMPTY_ALLOWED_OPTIONS.has(name)) || (inline === undefined && value.startsWith("--"))) {
        return fail(`--${name} needs a value, such as --${name} main.`);
      }
      if (name === "step") {
        flags.step ??= [];
        flags.step.push(value);
      } else {
        flags[camel(name)] = value;
      }
    } else if (FLAG_OPTIONS.has(name) && !token.includes("=")) {
      flags[camel(name)] = true;
      // Keep the new runtime-log form distinct from the existing build-log form:
      // `egg logs --follow <project>` versus `egg logs <deployment> --follow`.
      if (name === "follow" && words[0] === "logs" && words.length === 1) flags.projectFollow = true;
    } else {
      return fail(`Unknown option ${token}.`);
    }
  }

  if (flags.help || words[0] === "help") return { ok: true, command: "help", args: [], flags };
  if (words.length === 0) return fail("Say what to do, such as egg projects list.");

  const command = Object.keys(COMMANDS)
    .sort((a, b) => b.split(" ").length - a.split(" ").length)
    .find((candidate) => words.slice(0, candidate.split(" ").length).join(" ") === candidate);
  if (!command) {
    const choices = GROUPS.includes(words[0]) ? Object.keys(COMMANDS).filter((c) => c.startsWith(`${words[0]} `)) : [];
    if (choices.length > 0) return fail(`Use one of: ${choices.map((c) => `egg ${c}`).join(", ")}.`);
    return fail(`Unknown command "${words[0]}".`);
  }
  const rest = words.slice(command.split(" ").length);

  const spec = COMMANDS[command];
  for (const option of COMMAND_OPTIONS) {
    const key = camel(option);
    const given = VALUE_OPTIONS.has(option) ? flags[key] !== undefined : Boolean(flags[key]);
    if (given && !spec.options.includes(option)) {
      const owners = Object.keys(COMMANDS).filter((c) => COMMANDS[c].options.includes(option));
      return fail(`--${option} only works with ${owners.map((c) => `egg ${c}`).join(" or ")}.`);
    }
  }
  if (flags.target !== undefined && !["all", "production", "preview"].includes(flags.target)) {
    return fail("--target must be all, production, or preview.");
  }
  if (rest.length < spec.args.length) return fail(`egg ${command} needs ${spec.args[rest.length]}.`);
  if (rest.length > spec.args.length) return fail(`Too many arguments for egg ${command}.`);
  return { ok: true, command, args: rest, flags };
}

// --------------------------------------------------------------------- output

/** One cell per column, padded to the widest, with no trailing spaces. */
function table(header, rows) {
  const all = [header, ...rows];
  const widths = header.map((_, c) => Math.max(...all.map((r) => String(r[c]).length)));
  return all.map((r) => r.map((cell, c) => String(cell).padEnd(widths[c])).join("  ").trimEnd()).join("\n") + "\n";
}

/** Text from a server or a container is untrusted: drop escape and other control characters. */
const clean = (text) => String(text ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
const cleanTree = (value) => {
  if (typeof value === "string") return clean(value);
  if (Array.isArray(value)) return value.map(cleanTree);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, cleanTree(child)]));
  return value;
};
/** Keep long server messages inside a text table cell; JSON output keeps the full value. */
const clip = (text, at) => (text.length > at ? `${text.slice(0, at)}…` : text);

const dash = (value) => (value === null || value === undefined || value === "" ? "-" : value);
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const pct = (used, total) => (used !== null && total ? `${Math.round((used / total) * 100)}%` : "unknown");

function describeUsage(server, usage) {
  const mem = usage.memUsedMb === null ? "unknown" : `${usage.memUsedMb} / ${usage.memTotalMb} MB (${pct(usage.memUsedMb, usage.memTotalMb)})`;
  const disk = usage.diskUsedMb === null ? "unknown" : `${usage.diskUsedMb} / ${usage.diskTotalMb} MB (${pct(usage.diskUsedMb, usage.diskTotalMb)})`;
  const load = usage.cpuLoad === null ? "unknown" : `${usage.cpuLoad.toFixed(2)}${usage.cpus ? ` (${usage.cpus} cores)` : ""}`;
  return [`${clean(server.host)} (${server.id})`, `  CPU load  ${load}`, `  Memory    ${mem}`, `  Disk      ${disk}`, `  Checked   ${usage.checkedAt}`, ""].join("\n");
}

// -------------------------------------------------------------------- running

class UsageError extends Error {}
class Failure extends Error {}

// The values the API accepts, kept in step with web/src/server/db/schema.ts.
const RUNTIMES = ["node", "python", "static", "command", "go", "rust", "ruby", "php", "java"];
const WORKLOAD_KINDS = ["web", "worker"];
const DEPLOYMENT_MODES = ["native", "dockerfile", "compose"];
const BUILD_LOCATIONS = ["container", "github"];

/** `--auto-deploy on` turns it on, `--auto-deploy off` turns it off. */
function onOff(value, option) {
  if (value === "on") return true;
  if (value === "off") return false;
  throw new UsageError(`${option} takes on or off.`);
}

/** A value from a fixed set, such as the runtimes the server accepts. */
function oneOf(value, option, choices) {
  if (!choices.includes(value)) throw new UsageError(`${option} takes one of: ${choices.join(", ")}.`);
  return value;
}

const nullableOption = (value) => value === "" ? null : value;
const rootOption = (value) => value === "" ? "." : value;
const healthPathOption = (value) => value === "" ? "/" : value;
const containerPortOption = (value) => value === "" || value === "none" ? null : portNumber(value, "--container-port");

function portNumber(value, option = "--port") {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1024 || n > 65535 || (n >= 20000 && n <= 29999)) {
    throw new UsageError(`${option} takes a whole number from 1024 to 65535, excluding preview ports 20000 to 29999.`);
  }
  return n;
}

/** A project's slug (or id) to the project itself. The API wants ids. */
async function findProject(nest, slugOrId) {
  const { projects } = await nest.listProjects();
  const found = projects.find((p) => p.slug === slugOrId) ?? projects.find((p) => p.id === slugOrId);
  if (!found) throw new Failure(`No project with the slug "${slugOrId}". Run egg projects list to see yours.`);
  return found;
}

async function projectId(nest, slugOrId) {
  return (await findProject(nest, slugOrId)).id;
}

/** Everything under root that is not ignored, each folder before what is in it. Skipped .env files are noted. */
function* includedEntries(root, patterns, options, relative = "") {
  for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    if (isIgnoredPath(path, patterns, options)) {
      if (!options.includeEnv && isEnvFile(entry.name) && !isIgnoredPath(path, patterns, { includeEnv: true })) options.skippedEnv.push(path);
      continue;
    }
    yield { path, entry };
    if (entry.isDirectory()) yield* includedEntries(root, patterns, options, path);
  }
}

/** Copy exactly these entries to `stage`, so tar never has to interpret an ignore pattern itself. */
function stageEntries(root, entries, stage) {
  const makeFolder = (from, to) => {
    mkdirSync(to);
    chmodSync(to, statSync(from).mode | 0o700);
  };
  makeFolder(root, stage);
  for (const { path, entry } of entries) {
    const from = join(root, path);
    const to = join(stage, path);
    if (entry.isDirectory()) makeFolder(from, to);
    else if (entry.isSymbolicLink()) {
      try {
        symlinkSync(readlinkSync(from), to);
      } catch (error) {
        throw new Failure(`Could not copy the link ${clean(path)} (${error.code}). Add it to .eggignore and try again.`);
      }
    } else if (entry.isFile()) {
      copyFileSync(from, to);
      const { atime, mtime } = statSync(from);
      utimesSync(to, atime, mtime);
    }
  }
}

/** Windows PowerShell writes UTF-16 by default. Read as UTF-8, every pattern in it would silently match nothing. */
function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes.subarray(2)).swap16().toString("utf16le");
  const text = bytes.toString("utf8");
  if (text.includes("\u0000")) throw new Failure("Could not read .eggignore. Save it as UTF-8 and try again.");
  return text;
}

function eggignorePatterns(root) {
  try {
    return parseEggignore(decodeText(readFileSync(join(root, ".eggignore"))));
  } catch (error) {
    if (error && error.code === "ENOENT") return [];
    throw error;
  }
}

function archiveTooLargeMessage() {
  return "This folder exceeds the 64 MiB archive limit. Add large files or folders to .eggignore and try again.";
}

async function createTarGzip(root, patterns, options) {
  const entries = [];
  function* sizes() {
    for (const item of includedEntries(root, patterns, options)) {
      entries.push(item);
      if (item.entry.isFile()) yield statSync(join(root, item.path)).size;
    }
  }
  if (accountArchiveSize(sizes()).exceedsLimit) throw new Failure(archiveTooLargeMessage());

  // mkdtemp makes the folder readable by this user only.
  const temporary = mkdtempSync(join(tmpdir(), "egg-up-"));
  const remove = () => rmSync(temporary, { recursive: true, force: true });
  // `finally` does not run when the process is interrupted: remove the copy, then let the signal end it.
  const interrupted = (signal) => {
    remove();
    process.kill(process.pid, signal);
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    const stage = join(temporary, "source");
    stageEntries(root, entries, stage);
    return await tarFolder(stage);
  } finally {
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    remove();
  }
}

function tarFolder(folder) {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", ["-czf", "-", "."], { cwd: folder, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const chunks = [];
    const errorChunks = [];
    let bytes = 0;
    let errorBytes = 0;
    let exceeded = false;

    child.stdout.on("data", (chunk) => {
      if (exceeded) return;
      if (bytes + chunk.length > MAX_ARCHIVE_BYTES) {
        exceeded = true;
        child.kill();
        return;
      }
      bytes += chunk.length;
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      const remaining = 8 * 1024 - errorBytes;
      if (remaining <= 0) return;
      const kept = chunk.subarray(0, remaining);
      errorChunks.push(kept);
      errorBytes += kept.length;
    });
    child.once("error", (error) => reject(new Failure(`Could not create the archive with tar: ${error.message}`)));
    child.once("close", (code) => {
      if (exceeded) return reject(new Failure(archiveTooLargeMessage()));
      if (code !== 0) {
        const detail = Buffer.concat(errorChunks).toString("utf8").trim();
        return reject(new Failure(`Could not create the archive with tar${detail ? `: ${detail}` : "."}`));
      }
      resolve(Buffer.concat(chunks, bytes));
    });
  });
}

async function sendArchive(deps, project, archive) {
  const fetch = deps.fetch ?? (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
  if (!fetch) throw new Failure("No fetch is available here to upload the archive.");
  const root = String(deps.baseUrl ?? "").trim().replace(/\/+$/, "").replace(/\/api\/v1$/, "");
  const url = `${root}/api/v1/projects/${encodeURIComponent(project.id)}/deploy-archive`;
  const timeoutMs = deps.timeoutMs ?? UPLOAD_TIMEOUT_MS;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response;
  let text;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${deps.token}`,
        Accept: "application/json",
        "Content-Type": "application/gzip",
      },
      body: archive,
      signal: controller?.signal,
    });
    text = await response.text();
  } catch {
    const timedOut = controller?.signal.aborted === true;
    throw new Failure(
      timedOut
        ? `No answer within ${Math.round(timeoutMs / 1000)} seconds. Egg may still have queued it: check egg deployments list ${project.slug} before trying again.`
        : "Could not reach Egg."
    );
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (response.status === 404) throw new Failure("this Egg instance's API does not support archive deploys yet");
  if (response.status === 413) throw new Failure(archiveTooLargeMessage());
  if (!response.ok) {
    let message = `The server answered ${response.status}.`;
    try {
      const body = JSON.parse(text);
      if (typeof body?.error?.message === "string") message = clean(body.error.message);
    } catch {
      // Use the status when the server does not return a JSON API error.
    }
    throw new Failure(message);
  }

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Failure("The server answered with something that is not JSON.");
  }
  if (typeof body?.deploymentId !== "string" || body.deploymentId.length === 0) {
    throw new Failure("The server answered without a deployment id.");
  }
  return { deploymentId: body.deploymentId };
}

async function uploadProjectArchive(nest, projectReference, flags, out, deps, fail$) {
  const project = await findProject(nest, projectReference);
  const root = process.cwd();
  const patterns = eggignorePatterns(root);
  const options = { includeEnv: flags.includeEnv === true, skippedEnv: [] };
  const archive = await createTarGzip(root, patterns, options);
  if (options.skippedEnv.length > 0) {
    deps.stderr?.write(`Left out ${options.skippedEnv.map(clean).join(", ")}. Add --include-env to upload .env files.\n`);
  }
  const { deploymentId } = await sendArchive(deps, project, archive);
  if (flags.json) return out(json({ deploymentId }));

  out(`Queued deployment ${clean(deploymentId)}.\n`);
  // Keep the new command on the same build-log/status polling path as existing deployments.
  await COMMAND_RUNNERS.logs(nest, [deploymentId], { json: false, follow: true }, out, deps, fail$);
}

async function runTerminalUi(local) {
  let ui;
  try {
    ui = await import("../egg-ui.mjs");
  } catch (error) {
    const expectedUrl = new URL("../egg-ui.mjs", import.meta.url).href;
    const expectedPath = fileURLToPath(new URL("../egg-ui.mjs", import.meta.url));
    if (error?.code === "ERR_MODULE_NOT_FOUND" && (error.url === expectedUrl || String(error.message).includes(`'${expectedPath}'`))) {
      throw new Failure("The terminal dashboard is not available in this Egg CLI installation yet.");
    }
    throw error;
  }
  const runUi = ui.run ?? ui.runUi ?? ui.runEggUi ?? ui.runTerminalUi ?? ui.start ?? ui.main ?? ui.default;
  if (typeof runUi !== "function") throw new Failure("The terminal dashboard entry point is not available.");
  const result = await runUi(local);
  return Number.isInteger(result) ? result : 0;
}

/** A server's id, host or Nest username to its id. Needed by projects create. */
async function serverId(nest, ref) {
  const { servers } = await nest.listServers();
  const found = servers.find((s) => s.id === ref) ?? servers.find((s) => s.host === ref) ?? servers.find((s) => s.nestUsername === ref);
  if (!found) throw new Failure(`No server "${ref}". Run egg status to see yours.`);
  return found.id;
}

/** Resolve a shared set by its account-unique name. */
async function findEnvSet(nest, name) {
  const { envSets } = await nest.listEnvSets();
  const found = envSets.find((set) => set.name === name);
  if (!found) throw new Failure(`No shared environment set named "${clean(name)}". Run egg env sets list to see yours.`);
  return found;
}

/** Resolve a domain by id or case-insensitive DNS name. */
async function findDomain(nest, reference) {
  const { domains } = await nest.listDomains();
  const normalized = String(reference).toLowerCase().replace(/\.$/, "");
  const found = domains.find((domain) => domain.id === reference) ??
    domains.find((domain) => domain.domain.toLowerCase().replace(/\.$/, "") === normalized);
  if (!found) throw new Failure(`No domain "${clean(reference)}". Run egg domains list to see yours.`);
  return found;
}

async function findServiceDomain(nest, project, reference) {
  const { domains } = await nest.listDomains();
  const normalized = String(reference).toLowerCase().replace(/\.$/, "");
  const found = domains.find((domain) =>
    domain.projectId === project.id &&
    (domain.id === reference || domain.domain.toLowerCase().replace(/\.$/, "") === normalized)
  );
  if (!found) throw new Failure(`No domain "${clean(reference)}" is attached to service "${project.slug}". Run egg services domains ${project.slug} to see its domains.`);
  return found;
}

function serviceLines(project) {
  return [
    `Slug      ${project.slug}`,
    `Name      ${clean(project.name)}`,
    `Repo      ${dash(project.repo)}`,
    `Branch    ${clean(project.branch)}`,
    `Runtime   ${clean(project.runtime)}`,
    `Mode      ${clean(project.deploymentMode ?? "unknown")}`,
    `Build     ${clean(project.buildLocation ?? "unknown")}`,
    `Port      ${dash(project.listenPort ?? project.port)}`,
    `Start     ${dash(project.startCommand)}`,
    `Health    ${dash(project.healthPath)}`,
    `Auto      ${project.autoDeploy ? "deploys on push" : "off"}`,
    `State     ${project.state ?? "never deployed"}`,
    `Monitor   ${project.monitor}`,
    `Id        ${project.id}`,
  ];
}

function positiveInteger(value, option, maximum) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || (maximum !== undefined && n > maximum)) {
    throw new UsageError(`${option} must be a whole number from 1${maximum === undefined ? "" : ` to ${maximum}`}.`);
  }
  return n;
}

const deploymentLine = (d) => `${d.id} (${d.env}, ${d.branch}, ${d.state})`;

/** The same project table for list and search. */
const projectsTable = (projects) =>
  table(["SLUG", "NAME", "STATE", "MONITOR", "BRANCH"], projects.map((p) => [p.slug, clean(p.name), p.state ?? "none", p.monitor, p.branch]));

/** One project as labeled lines, for show, create and update. */
const projectLines = (p) => [
  `Slug      ${p.slug}`,
  `Name      ${clean(p.name)}`,
  `Repo      ${dash(p.repo)}`,
  `Branch    ${p.branch}`,
  `Runtime   ${p.runtime}`,
  `Mode      ${p.deploymentMode ?? "unknown"}`,
  `Build     ${p.buildLocation ?? "unknown"}`,
  `Port      ${p.port}`,
  `Start     ${dash(p.startCommand)}`,
  `Health    ${p.healthPath}`,
  `Auto      ${p.autoDeploy ? "deploys on push" : "off"}`,
  `State     ${p.state ?? "never deployed"}`,
  `Monitor   ${p.monitor}`,
  `Id        ${p.id}`,
];

/** Print log lines newer than `after`; returns the id of the last one seen. */
async function printLogs(nest, id, after, emit, deps) {
  let last = after;
  // A long log takes several pages. After a 429 the read resumes from the last line printed.
  await waitOutRateLimit(async () => {
    for await (const line of nest.deploymentLogLines(id, { after: last })) {
      if (line.id <= last) continue;
      last = line.id;
      emit(line);
    }
  }, deps.sleep);
  return last;
}

/** Poll runtime-log snapshots because this endpoint has no cursor/after parameter. */
async function followRuntimeLogs(nest, projectIdValue, flags, out, deps) {
  let previous = [];
  let interrupted = false;
  const onInterrupt = () => { interrupted = true; };
  process.on("SIGINT", onInterrupt);
  try {
    while (!interrupted) {
      const { lines } = await nest.getLogs(projectIdValue, { lines: 1000 });
      if (interrupted) break;
      const fresh = diffLogLines(previous, lines);
      for (const line of fresh) {
        out(flags.json ? `${JSON.stringify({ projectId: projectIdValue, line })}\n` : `${clean(line)}\n`);
      }
      previous = lines.slice();
      if (!interrupted) await deps.sleep(deps.pollMs);
    }
  } finally {
    process.removeListener("SIGINT", onInterrupt);
    if (interrupted) out("\n");
  }
}

/** One jobs table backs both `jobs status` and `jobs list [--status]`. */
async function printJobs(nest, slug, includeStatus, flags, out) {
  const data = await nest.listJobs(await projectId(nest, slug), { status: includeStatus });
  if (flags.json) return out(json(data));
  if (data.jobs.length === 0) return out(`No scheduled jobs for ${clean(slug)}.\n`);
  const statuses = new Map((data.status ?? []).map((status) => [status.id, status]));
  out(table(
    ["ID", "NAME", "STATE", "TIMER", "NEXT RUN", "LAST END", "EXIT"],
    data.jobs.map((job) => {
      const status = statuses.get(job.id);
      return [
        job.id,
        clean(job.name),
        status?.state ?? "not read",
        status ? (status.armed ? "armed" : "off") : "not read",
        dash(job.nextRunAt),
        dash(status?.lastEndedAt),
        dash(status?.exitCode),
      ];
    })
  ));
}

const COMMAND_RUNNERS = {
  async whoami(nest, _args, flags, out) {
    const me = await nest.me();
    if (flags.json) return out(json(me));
    out(
      [
        `User      ${clean(me.user.name)}`,
        `Token     ${clean(me.token.name)}`,
        `Scopes    ${me.token.scopes.join(", ") || "none"}`,
        `Expires   ${me.token.expiresAt}`,
        `Servers   ${me.counts.servers}`,
        `Projects  ${me.counts.projects}`,
        "",
      ].join("\n")
    );
  },

  async "account show"(nest, _args, flags, out) {
    const me = await nest.me();
    const result = { user: me.user, counts: me.counts };
    if (flags.json) return out(json(result));
    out([`Name      ${clean(me.user.name)}`, `Servers   ${me.counts.servers}`, `Projects  ${me.counts.projects}`, ""].join("\n"));
  },

  async "token show"(nest, _args, flags, out) {
    const { token } = await nest.me();
    if (flags.json) return out(json({ token }));
    out([`Name      ${clean(token.name)}`, `Scopes    ${token.scopes.join(", ") || "none"}`, `Expires   ${token.expiresAt}`, ""].join("\n"));
  },

  async "servers list"(nest, _args, flags, out) {
    const data = await nest.listServers();
    if (flags.json) return out(json(data));
    if (data.servers.length === 0) return out("No servers yet.\n");
    out(table(
      ["ID", "NEST USER", "HOST", "STATUS", "LAST CHECK"],
      data.servers.map((server) => [server.id, clean(server.nestUsername), clean(server.host), server.status, dash(server.lastCheckedAt)])
    ));
  },

  async "servers show"(nest, [serverIdValue], flags, out) {
    const { servers } = await nest.listServers();
    const server = servers.find((item) => item.id === serverIdValue);
    if (!server) throw new Failure(`No server "${clean(serverIdValue)}". Run egg servers list to see yours.`);
    if (flags.json) return out(json({ server }));
    out([
      `Id          ${server.id}`,
      `Nest user   ${clean(server.nestUsername)}`,
      `Host        ${clean(server.host)}`,
      `Status      ${server.status}`,
      `Last check  ${dash(server.lastCheckedAt)}`,
      `Added       ${server.createdAt}`,
      "",
    ].join("\n"));
  },

  async "servers inventory"(nest, [serverIdValue], flags, out) {
    const data = cleanTree(await nest.getContainerInventory(serverIdValue));
    const inventory = data.inventory;
    if (flags.json) return out(json(data));
    const lines = [
      `Container ${inventory.serverName} (${inventory.serverId})`,
      `Checked   ${inventory.checkedAt}`,
      `Disk      ${inventory.disk ? `${inventory.disk.usedMb} / ${inventory.disk.totalMb} MB` : "unknown"}`,
      `Ports     ${inventory.portsKnown ? "list available" : "could not be listed"}`,
      "",
    ];
    if (inventory.projects.length) {
      lines.push("Egg projects");
      lines.push(table(
        ["SLUG", "MODE", "STATE", "PORT", "PORT USE", "FOLDER"],
        inventory.projects.map((project) => [
          project.slug,
          project.deploymentMode ?? "unknown",
          project.serviceState ?? "missing",
          dash(project.port),
          project.portStatus ?? "unknown",
          project.folderKb === null ? "-" : `${project.folderKb} KB`,
        ])
      ).trimEnd());
    }
    const previews = inventory.projects.flatMap((project) => project.previews.map((preview) => ({ project: project.slug, ...preview })));
    if (previews.length) {
      lines.push("", "Preview services");
      lines.push(table(["PROJECT", "BRANCH", "PORT", "STATE"], previews.map((preview) => [preview.project, preview.branch, dash(preview.port), preview.state])).trimEnd());
    }
    if (inventory.leftovers.length) {
      lines.push("", "Unmanaged leftovers (remove through the dashboard)");
      lines.push(table(["KIND", "SLUG", "NAME", "STATE", "SIZE", "PORTS"], inventory.leftovers.map((item) => [
        item.kind, item.slug, item.name, item.state ?? "unknown", item.sizeKb === null ? "-" : `${item.sizeKb} KB`, item.ports.join(", ") || "-",
      ])).trimEnd());
    }
    if (inventory.otherPorts.length) {
      lines.push("", "Other listening ports");
      lines.push(table(["PORT", "ADDRESS", "PROCESS"], inventory.otherPorts.map((item) => [item.port, item.addresses.join(", "), item.process ?? "unknown"])).trimEnd());
    }
    if (inventory.conflicts.length) {
      lines.push("", "Port conflicts");
      lines.push(table(["PROJECT", "PORT", "HELD BY"], inventory.conflicts.map((item) => [item.slug, item.port, item.heldBy])).trimEnd());
    }
    lines.push("");
    out(lines.join("\n"));
  },

  async "projects list"(nest, _args, flags, out) {
    const data = await nest.listProjects();
    if (flags.json) return out(json(data));
    if (data.projects.length === 0) return out("No projects yet.\n");
    out(projectsTable(data.projects));
  },

  async "projects show"(nest, [slug], flags, out) {
    const data = await nest.getProject(await projectId(nest, slug));
    if (flags.json) return out(json(data));
    out([...projectLines(data.project), ""].join("\n"));
  },

  async "projects search"(nest, [text], flags, out) {
    // No API endpoint searches projects: the owner's list is fetched and matched here.
    const { projects } = await nest.listProjects();
    const needle = text.toLowerCase();
    const found = projects.filter((p) => [p.slug, p.name, p.repo].some((v) => v !== null && String(v).toLowerCase().includes(needle)));
    if (flags.json) return out(json({ projects: found }));
    if (found.length === 0) return out(`No projects match "${clean(text)}".\n`);
    out(projectsTable(found));
  },

  async "projects create"(nest, [name], flags, out) {
    if (!flags.server) throw new UsageError("projects create needs --server. egg status lists your servers.");
    if (!flags.repo) throw new UsageError("projects create needs --repo, a public https repository URL.");
    if (!flags.runtime) throw new UsageError(`projects create needs --runtime. One of: ${RUNTIMES.join(", ")}.`);
    if (!/^https:\/\//.test(flags.repo)) {
      throw new UsageError("--repo must be a plain https URL, such as https://github.com/owner/name.git.");
    }

    const input = {
      serverId: await serverId(nest, flags.server),
      name,
      repoUrl: flags.repo,
      runtime: oneOf(flags.runtime, "--runtime", RUNTIMES),
    };
    if (flags.slug !== undefined) input.slug = flags.slug;
    if (flags.branch !== undefined) input.productionBranch = flags.branch;
    if (flags.port !== undefined) input.port = portNumber(flags.port);
    if (flags.workload !== undefined) input.workloadKind = oneOf(flags.workload, "--workload", WORKLOAD_KINDS);
    if (flags.mode !== undefined) input.deploymentMode = oneOf(flags.mode, "--mode", DEPLOYMENT_MODES);
    if (flags.buildLocation !== undefined) input.buildLocation = oneOf(flags.buildLocation, "--build-location", BUILD_LOCATIONS);
    if (flags.dockerfile !== undefined) input.dockerfilePath = nullableOption(flags.dockerfile);
    if (flags.composeFile !== undefined) input.composeFilePath = nullableOption(flags.composeFile);
    if (flags.composeService !== undefined) input.composeService = nullableOption(flags.composeService);
    if (flags.containerPort !== undefined) input.containerPort = containerPortOption(flags.containerPort);
    if (flags.rootDir !== undefined) input.rootDir = rootOption(flags.rootDir);
    if (flags.install !== undefined) input.installCommand = nullableOption(flags.install);
    if (flags.build !== undefined) input.buildCommand = nullableOption(flags.build);
    if (flags.start !== undefined) input.startCommand = nullableOption(flags.start);
    if (flags.outputDir !== undefined) input.outputDir = nullableOption(flags.outputDir);
    if (flags.healthPath !== undefined) input.healthPath = healthPathOption(flags.healthPath);
    if (flags.autoDeploy !== undefined) input.autoDeploy = onOff(flags.autoDeploy, "--auto-deploy");

    const data = await nest.createProject(input);
    if (flags.json) return out(json(data));
    const p = data.project;
    out([`Created ${p.slug}.`, ...projectLines(p), "", `Not deployed yet. Start it with: egg deploy ${p.slug}`, ""].join("\n"));
  },

  async "projects update"(nest, [slug], flags, out) {
    const changes = {};
    if (flags.branch !== undefined) changes.productionBranch = flags.branch;
    if (flags.runtime !== undefined) changes.runtime = oneOf(flags.runtime, "--runtime", RUNTIMES);
    if (flags.mode !== undefined) changes.deploymentMode = oneOf(flags.mode, "--mode", DEPLOYMENT_MODES);
    if (flags.buildLocation !== undefined) changes.buildLocation = oneOf(flags.buildLocation, "--build-location", BUILD_LOCATIONS);
    if (flags.dockerfile !== undefined) changes.dockerfilePath = nullableOption(flags.dockerfile);
    if (flags.composeFile !== undefined) changes.composeFilePath = nullableOption(flags.composeFile);
    if (flags.composeService !== undefined) changes.composeService = nullableOption(flags.composeService);
    if (flags.containerPort !== undefined) changes.containerPort = containerPortOption(flags.containerPort);
    if (flags.port !== undefined) changes.port = portNumber(flags.port);
    if (flags.rootDir !== undefined) changes.rootDir = rootOption(flags.rootDir);
    if (flags.install !== undefined) changes.installCommand = nullableOption(flags.install);
    if (flags.build !== undefined) changes.buildCommand = nullableOption(flags.build);
    if (flags.start !== undefined) changes.startCommand = nullableOption(flags.start);
    if (flags.outputDir !== undefined) changes.outputDir = nullableOption(flags.outputDir);
    if (flags.healthPath !== undefined) changes.healthPath = healthPathOption(flags.healthPath);
    if (flags.autoDeploy !== undefined) changes.autoDeploy = onOff(flags.autoDeploy, "--auto-deploy");
    if (Object.keys(changes).length === 0) {
      throw new UsageError("Say what to change, such as --branch main or --auto-deploy off. Nothing was sent.");
    }
    const data = await nest.updateProject(await projectId(nest, slug), changes);
    if (flags.json) return out(json(data));
    out([`Updated ${data.project.slug}. The change reaches the app at the next deploy.`, ...projectLines(data.project), ""].join("\n"));
  },

  async "projects delete"(nest, [slug], flags, out) {
    const found = await findProject(nest, slug);
    // The exact slug has to be typed, as the dashboard asks.
    if (flags.confirm !== found.slug) {
      throw new UsageError(`Type the project's slug to confirm deleting it: egg projects delete ${found.slug} --confirm ${found.slug}`);
    }
    const data = await nest.deleteProject(found.id, found.name, { removeFromServer: Boolean(flags.removeFromServer) });
    if (flags.json) return out(json(data));
    out(
      [
        `Deleted ${found.slug}. ${RESTORE_HINT}`,
        flags.removeFromServer
          ? "Its service, scheduled jobs, previews and releases were removed from the server too. The shared data folder is kept."
          : "The app and its scheduled jobs keep running on the server, now unmanaged by Egg.",
        "",
      ].join("\n")
    );
  },

  async "projects status"(nest, [slug], flags, out) {
    const found = await findProject(nest, slug);
    const [{ project }, { statusPage }] = await Promise.all([
      nest.getProject(found.id),
      nest.getStatusPage(found.id),
    ]);
    const result = { project, statusPage };
    if (flags.json) return out(json(result));
    const latest = project.latestDeployment;
    out([
      `Project       ${clean(project.slug)}`,
      `Monitor       ${project.monitor}`,
      `Latest deploy ${latest ? `${latest.state} (${latest.id})` : "none"}`,
      ...(latest ? [`Branch        ${clean(latest.branch)}`, `Commit        ${dash(latest.sha?.slice(0, 7))}`] : []),
      `Status page   ${statusPage.published ? dash(statusPage.url) : "not published"}`,
      "",
    ].join("\n"));
  },

  async "status-page show"(nest, [slug], flags, out) {
    const data = await nest.getStatusPage(await projectId(nest, slug));
    if (flags.json) return out(json(data));
    out(`Status page for ${clean(slug)}: ${data.statusPage.published ? clean(data.statusPage.url) : "not published"}\n`);
  },

  async "projects branch"(nest, [slug, branch], flags, out) {
    const found = await findProject(nest, slug);
    const data = await nest.updateProject(found.id, { productionBranch: branch });
    if (flags.json) return out(json(data));
    out(`Production branch for ${data.project.slug} is now ${clean(data.project.branch)}. The repository is unchanged.\n`);
  },

  async deploy(nest, [slug], flags, out) {
    const data = await nest.deploy(await projectId(nest, slug), flags.branch ? { branch: flags.branch } : {});
    if (flags.json) return out(json(data));
    const d = data.deployment;
    out(`Queued deployment ${deploymentLine(d)}.\nFollow the build: egg logs ${d.id} --follow\n`);
  },

  async up(nest, [projectReference], flags, out, deps, fail$) {
    return uploadProjectArchive(nest, projectReference, flags, out, deps, fail$);
  },

  async upload(nest, [projectReference], flags, out, deps, fail$) {
    return uploadProjectArchive(nest, projectReference, flags, out, deps, fail$);
  },

  async "deployments list"(nest, [slug], flags, out) {
    const data = await nest.listDeployments(await projectId(nest, slug));
    if (flags.json) return out(json(data));
    if (data.deployments.length === 0) return out("No deployments yet.\n");
    out(
      table(
        ["ID", "STATE", "ENV", "BRANCH", "SHA", "CREATED", "DURATION"],
        data.deployments.map((d) => [
          d.id,
          d.state,
          d.env,
          clean(d.branch),
          d.sha ? d.sha.slice(0, 7) : "-",
          d.createdAt,
          d.durationMs === null ? "-" : `${Math.round(d.durationMs / 1000)}s`,
        ])
      )
    );
  },

  async "deployments rollout"(nest, [deploymentId], flags, out) {
    const data = await nest.getDeploymentRollout(deploymentId);
    if (flags.json) return out(json(cleanTree(data)));
    const rollout = data.rollout;
    const lines = [
      `Deployment ${rollout.deploymentId}: ${rollout.outcome}`,
      `Phase     ${clean(rollout.phase.label)} (${rollout.phase.status})`,
      `Summary   ${clean(rollout.summary)}`,
      `Next step ${clean(rollout.nextStep)}`,
      `Readiness ${clean(rollout.readinessNote)}`,
    ];
    if (rollout.stages.length) {
      lines.push("", "Stages");
      lines.push(table(
        ["STAGE", "STATUS", "AT", "DURATION", "DETAIL"],
        rollout.stages.map((stage) => [stage.label, stage.status, dash(stage.at), stage.durationMs === null ? "-" : `${Math.round(stage.durationMs / 1000)}s`, dash(clean(stage.detail))])
      ).trimEnd());
    }
    if (rollout.logContext.lines.length) {
      lines.push("", "Recent log context");
      lines.push(...rollout.logContext.lines.map((line) => `${line.at}  ${line.level.padEnd(5)}  ${clean(line.message)}`));
    }
    if (rollout.logContext.hasEarlierLines) lines.push("", `Earlier output: egg logs ${rollout.deploymentId}`);
    lines.push("");
    out(lines.join("\n"));
  },

  async "deployments metrics"(nest, [deploymentId], flags, out) {
    const data = await nest.getDeploymentMetrics(deploymentId, { hours: positiveInteger(flags.hours, "--hours", 168) });
    if (flags.json) return out(json(data));
    const metrics = data.metrics;
    const lines = [
      `Deployment ${clean(metrics.deploymentId)} (${clean(metrics.projectSlug)})`,
      `Window     ${metrics.hours} hours`,
      `Samples    ${metrics.sampleCount}${metrics.sampled ? ` (condensed to ${metrics.points.length} points)` : ""}`,
      `Memory     peak ${metrics.memPeakMb === null ? "unknown" : `${metrics.memPeakMb} MB`}`,
      `CPU        peak ${metrics.cpuPeakPercent === null ? "unknown" : `${metrics.cpuPeakPercent}%`}`,
    ];
    if (metrics.points.length) {
      const recent = metrics.points.slice(-20);
      lines.push("", `Recent points${metrics.points.length > recent.length ? " (last 20)" : ""}`);
      lines.push(table(
        ["AT", "CPU", "MEMORY"],
        recent.map((point) => [
          point.at,
          point.cpuPercent === null ? "unknown" : `${point.cpuPercent.toFixed(1)}%`,
          point.memMb === null ? "unknown" : `${point.memMb} MB`,
        ])
      ).trimEnd());
    } else {
      lines.push("", "No release-attributed service samples in this window.");
    }
    lines.push("");
    out(lines.join("\n"));
  },

  async logs(nest, [id], flags, out, deps, fail$) {
    if (flags.follow && flags.projectFollow) {
      const project = await findProject(nest, id);
      return followRuntimeLogs(nest, project.id, flags, out, deps);
    }

    const text = (l) => `${l.at}  ${l.level.padEnd(5)}  ${clean(l.message)}\n`;
    const emit = (l) => out(flags.json ? JSON.stringify(l) + "\n" : text(l));

    if (!flags.follow) {
      if (!flags.json) return void (await printLogs(nest, id, 0, emit, deps));
      const lines = [];
      await printLogs(nest, id, 0, (l) => lines.push(l), deps);
      return out(json({ deploymentId: id, lines }));
    }

    let after = 0;
    for (;;) {
      after = await printLogs(nest, id, after, emit, deps);
      const { deployment } = await nest.getDeployment(id);
      if (FINAL_STATES.has(deployment.state)) {
        await printLogs(nest, id, after, emit, deps);
        if (deployment.state === "ready") return;
        const why = deployment.error ? `: ${clean(deployment.error)}` : "";
        return fail$(`Deployment ${id} finished with state ${deployment.state}${why}`);
      }
      await deps.sleep(deps.logPollMs);
    }
  },

  async redeploy(nest, [id], flags, out) {
    const data = await nest.redeploy(id);
    if (flags.json) return out(json(data));
    out(`Queued a new build of ${id} as deployment ${deploymentLine(data.deployment)}.\nFollow it: egg logs ${data.deployment.id} --follow\n`);
  },

  async cancel(nest, [id], flags, out) {
    const data = await nest.cancelDeployment(id);
    if (flags.json) return out(json(data));
    out(`Cancelled deployment ${data.deployment.id} (${data.deployment.state}).\n`);
  },

  async rollback(nest, [id], flags, out) {
    const data = await nest.rollback(id);
    if (flags.json) return out(json(data));
    out(`Queued a rollback to ${id} as deployment ${deploymentLine(data.deployment)}.\nFollow it: egg logs ${data.deployment.id} --follow\n`);
  },

  async "env names"(nest, [slug], flags, out) {
    const data = await nest.listEnvNames(await projectId(nest, slug));
    if (flags.json) return out(json(data));
    if (data.env.length === 0) return out("No environment variables.\n");
    out(table(["KEY", "TARGET"], data.env.map((e) => [e.key, e.target])));
  },

  async "env set"(nest, [slug, key, value], flags, out) {
    const data = await nest.setEnvVar(await projectId(nest, slug), key, { value, target: flags.target });
    if (flags.json) return out(json(data));
    out(`Set ${clean(data.env.key)} (${data.env.target}) on ${clean(slug)}. The value is write-only.\n`);
  },

  async "env rm"(nest, [slug, key], flags, out) {
    const data = await nest.deleteEnvVar(await projectId(nest, slug), key, { target: flags.target });
    if (flags.json) return out(json(data));
    out(`Removed ${clean(key)} from ${clean(slug)} (${data.deleted.map((entry) => entry.target).join(", ")}).\n`);
  },

  async "env pull"(nest, [slug], flags, out) {
    const data = await nest.exportEnvPlaceholders(await projectId(nest, slug));
    // Defense in depth: the API only sends the literal placeholder, but this command's
    // whole job is never writing a real value to disk, so check before writing.
    if (data.env.some((entry) => entry.value !== "__PLACEHOLDER__")) {
      throw new Failure("The server returned something other than placeholders; nothing was written.");
    }
    const file = flags.out ?? ".env.example";
    if (existsSync(file) && !readFileSync(file, "utf8").startsWith("# Variable names for")) {
      throw new UsageError(`${file} already exists and was not written by egg env pull. Move it aside or pass --out <file>.`);
    }
    const keys = [...new Set(data.env.map((entry) => entry.key))].sort();
    writeFileSync(
      file,
      [
        `# Variable names for ${clean(slug)} on Egg. Egg never returns real values,`,
        "# so every line below is a placeholder: replace __PLACEHOLDER__ yourself.",
        ...keys.map((key) => `${key}=__PLACEHOLDER__`),
      ].join("\n") + "\n",
      "utf8"
    );
    if (flags.json) return out(json({ file, keys: keys.length }));
    out(`Wrote ${keys.length} variable name${keys.length === 1 ? "" : "s"} to ${file} as KEY=__PLACEHOLDER__.\nEgg never returns real values; fill in the placeholders yourself.\n`);
  },

  async "env sets list"(nest, _args, flags, out) {
    const data = await nest.listEnvSets();
    if (flags.json) return out(json(data));
    if (data.envSets.length === 0) return out("No shared environment sets.\n");
    out(table(
      ["NAME", "DEFAULT", "VARIABLES"],
      data.envSets.map((set) => [clean(set.name), set.isDefault ? "yes" : "-", String(set.env.length)])
    ));
  },

  async "env sets show"(nest, [name], flags, out) {
    const set = await findEnvSet(nest, name);
    const data = { envSet: { id: set.id, name: set.name, isDefault: set.isDefault }, env: set.env };
    if (flags.json) return out(json(data));
    out(`Shared environment set ${clean(set.name)}${set.isDefault ? " (default)" : ""}\n`);
    if (set.env.length === 0) return out("No environment variables.\n");
    out(table(["KEY", "TARGET"], set.env.map((entry) => [clean(entry.key), entry.target])));
  },

  async "env sets create"(nest, [name], flags, out) {
    const data = await nest.createEnvSet({ name, default: Boolean(flags.default) });
    if (flags.json) return out(json(data));
    out(`Created shared environment set ${clean(data.envSet.name)}${data.envSet.isDefault ? " and made it the default" : ""}.\n`);
  },

  async "env sets rename"(nest, [name, newName], flags, out) {
    const set = await findEnvSet(nest, name);
    const data = await nest.updateEnvSet(set.id, { name: newName });
    if (flags.json) return out(json(data));
    out(`Renamed shared environment set ${clean(set.name)} to ${clean(data.envSet.name)}.\n`);
  },

  async "env sets rm"(nest, [name], flags, out) {
    const set = await findEnvSet(nest, name);
    if (flags.confirm !== set.name) {
      throw new UsageError(`Deleting this set permanently removes all its variables. Type its exact name: egg env sets rm ${set.name} --confirm ${set.name}`);
    }
    const data = await nest.deleteEnvSet(set.id, flags.confirm);
    if (flags.json) return out(json(data));
    out(`Deleted shared environment set ${clean(set.name)} and its variables.\n`);
  },

  async "env sets default"(nest, [name], flags, out) {
    const set = await findEnvSet(nest, name);
    const data = await nest.updateEnvSet(set.id, { default: true });
    if (flags.json) return out(json(data));
    out(`Made shared environment set ${clean(data.envSet.name)} the default.\n`);
  },

  async "env sets unset-default"(nest, [name], flags, out) {
    const set = await findEnvSet(nest, name);
    const data = await nest.updateEnvSet(set.id, { default: false });
    if (flags.json) return out(json(data));
    out(`Cleared the default setting on shared environment set ${clean(data.envSet.name)}.\n`);
  },

  async "env sets set"(nest, [name, key, value], flags, out) {
    const set = await findEnvSet(nest, name);
    const data = await hidingValue(value, () => nest.setEnvSetVar(set.id, key, { value, target: flags.target }));
    if (flags.json) return out(json(data));
    out(`Set ${clean(data.env.key)} (${data.env.target}) on ${clean(set.name)}. The value is write-only.\n`);
  },

  async "env sets unset"(nest, [name, key], flags, out) {
    const set = await findEnvSet(nest, name);
    const data = await nest.deleteEnvSetVar(set.id, key, { target: flags.target });
    if (flags.json) return out(json(data));
    out(`Removed ${clean(key)} from ${clean(set.name)} (${data.deleted.map((entry) => entry.target).join(", ")}).\n`);
  },

  async "domains list"(nest, _args, flags, out) {
    const data = await nest.listDomains();
    if (flags.json) return out(json(data));
    if (data.domains.length === 0) return out("No domains yet.\n");
    out(table(["DOMAIN", "STATUS", "PROJECT", "PORT"], data.domains.map((d) => [clean(d.domain), d.status, dash(clean(d.projectName)), d.port])));
  },

  async "domains add"(nest, [domain], flags, out) {
    if (!flags.server) throw new UsageError("domains add needs --server. egg status lists your servers.");
    if (flags.port === undefined) throw new UsageError("domains add needs --port, the port the app listens on.");
    const port = positiveInteger(flags.port, "--port", 65535);
    const data = await nest.addDomain({
      serverId: await serverId(nest, flags.server),
      domain,
      port,
      ...(flags.project ? { projectId: await projectId(nest, flags.project) } : {}),
    });
    if (flags.json) return out(json(data));
    const lines = [`Recorded ${clean(data.domain.domain)} in Egg.`];
    for (const step of data.instructions.steps) lines.push(`- ${clean(step)}`);
    if (data.instructions.cname) lines.push(`CNAME ${clean(data.instructions.cname.name)} -> ${clean(data.instructions.cname.value)}`);
    if (data.instructions.txt) lines.push(`TXT ${clean(data.instructions.txt.name)} -> ${clean(data.instructions.txt.value)}`);
    lines.push("Egg does not change DNS or the Nest dashboard mapping.", "");
    out(lines.join("\n"));
  },

  async "domains get"(nest, [reference], flags, out) {
    const domain = await findDomain(nest, reference);
    if (flags.json) return out(json({ domain }));
    out([
      `Domain   ${clean(domain.domain)}`,
      `Status   ${domain.status}`,
      `Project  ${dash(clean(domain.projectName))}`,
      `Port     ${domain.port}`,
      `Server   ${domain.serverId}`,
      `Id       ${domain.id}`,
      "",
    ].join("\n"));
  },

  async "domains update"(nest, [reference], flags, out) {
    if (flags.port === undefined && flags.project === undefined) {
      throw new UsageError("domains update needs --port, --project, or both.");
    }
    const domain = await findDomain(nest, reference);
    const changes = {};
    if (flags.port !== undefined) changes.port = positiveInteger(flags.port, "--port", 65535);
    if (flags.project !== undefined) {
      changes.projectId = flags.project === "none" ? null : await projectId(nest, flags.project);
    }
    const data = await nest.updateDomain(domain.id, changes);
    if (flags.json) return out(json(data));
    const lines = [`Updated ${clean(data.domain.domain)} in Egg.`];
    if (data.needsNestChange) lines.push("The Nest dashboard mapping must also be updated by hand.");
    for (const step of data.instructions?.steps ?? []) lines.push(`- ${clean(step)}`);
    if (data.instructions?.cname) lines.push(`CNAME ${clean(data.instructions.cname.name)} -> ${clean(data.instructions.cname.value)}`);
    if (data.instructions?.txt) lines.push(`TXT ${clean(data.instructions.txt.name)} -> ${clean(data.instructions.txt.value)}`);
    lines.push("");
    out(lines.join("\n"));
  },

  async "domains delete"(nest, [reference], flags, out) {
    const domain = await findDomain(nest, reference);
    if (flags.confirm !== domain.domain) {
      throw new UsageError(`Deleting a domain removes only Egg's record. Confirm with its exact name: egg domains delete ${domain.id} --confirm ${domain.domain}`);
    }
    const data = await nest.removeDomain(domain.id);
    if (flags.json) return out(json(data));
    out(`Removed ${clean(domain.domain)} from Egg. Its Nest mapping and DNS record are unchanged.\n`);
  },

  async "domains verify"(nest, [reference], flags, out) {
    const domain = await findDomain(nest, reference);
    const data = await nest.verifyDomain(domain.id);
    if (flags.json) return out(json({ domain: domain.domain, ...data }));
    const lines = [`Domain ${clean(domain.domain)}: ${data.status}`];
    if (data.reason) lines.push(`Reason: ${clean(data.reason)}`);
    if (data.app.skipped) {
      lines.push(`App check skipped: ${clean(data.app.reason ?? "not available")}`);
    } else {
      lines.push(`Certificate: ${clean(data.app.certificateLabel)}${data.app.certificateVerified ? " (verified)" : " (not verified)"}`);
      for (const answer of data.app.answers) {
        lines.push(`${answer.ok ? "OK" : "Failed"} ${clean(answer.path)} (${answer.statusCode ?? "no response"}): ${clean(answer.message)}`);
      }
      if (data.app.problem) lines.push(`Problem: ${clean(data.app.problem)}`);
    }
    lines.push("");
    out(lines.join("\n"));
  },

  async "github installations"(nest, _args, flags, out) {
    const data = await nest.listGithubInstallations();
    if (flags.json) return out(json(data));
    if (!data.configured) return out("The GitHub App is not configured on this Egg.\n");
    if (data.installations.length === 0) return out(`No GitHub App installations are linked. Install the App: ${dash(data.installUrl)}\n`);
    out(table(["ID", "ACCOUNT", "TYPE"], data.installations.map((item) => [item.id, clean(item.account), clean(item.type)])));
  },

  async "github repos"(nest, [rawInstallationId], flags, out) {
    const installationId = positiveInteger(rawInstallationId, "installation id");
    const data = await nest.listGithubRepos(installationId);
    if (flags.json) return out(json(data));
    if (data.repos.length === 0) return out("No repositories are available to this installation.\n");
    out(table(
      ["REPOSITORY", "PRIVATE", "DEFAULT BRANCH", "PUSHED"],
      data.repos.map((repo) => [clean(repo.fullName), repo.private ? "yes" : "no", clean(repo.defaultBranch), dash(repo.pushedAt)])
    ));
  },

  async "github branches"(nest, [rawInstallationId, repo], flags, out) {
    const installationId = positiveInteger(rawInstallationId, "installation id");
    const data = await nest.listGithubBranches(installationId, repo);
    if (flags.json) return out(json(data));
    if (data.branches.length === 0) return out(`No branches in ${clean(repo)}.\n`);
    out(table(["BRANCH", "HEAD", "PROTECTED"], data.branches.map((branch) => [clean(branch.name), dash(branch.sha?.slice(0, 7)), branch.protected ? "yes" : "no"])));
  },

  async "build credentials show"(nest, [slug], flags, out) {
    const project = await findProject(nest, slug);
    const data = await nest.getBuildCredentials(project.id);
    if (flags.json) return out(json(data));
    if (!data.configured) return out(`No GitHub build credentials are configured for ${clean(project.slug)}.\n`);
    out(table(
      ["SCOPE", "CREATED", "EXPIRES", "EXPIRED"],
      data.credentials.map((credential) => [credential.scope, credential.createdAt, credential.expiresAt, credential.expired ? "yes" : "no"])
    ));
  },

  async "build credentials create"(nest, [slug], flags, out) {
    const project = await findProject(nest, slug);
    if (flags.confirm !== project.slug) {
      throw new UsageError(`This replaces all four build credentials and invalidates the previous GitHub secrets. Type the exact project slug: egg build credentials create ${project.slug} --confirm ${project.slug}`);
    }
    const data = await nest.createBuildCredentials(project.id);
    if (flags.json) return out(json(data));
    out([
      `New build credentials for ${clean(project.slug)} (shown once; save them as GitHub Actions secrets):`,
      `EGG_UPLOAD_PRODUCTION_TOKEN=${data.productionUploadToken}`,
      `EGG_ENV_PRODUCTION_TOKEN=${data.productionEnvToken}`,
      `EGG_UPLOAD_PREVIEW_TOKEN=${data.previewUploadToken}`,
      `EGG_ENV_PREVIEW_TOKEN=${data.previewEnvToken}`,
      `Expires ${data.expiresAt}`,
      "Store the production pair in the egg-production GitHub Environment and the preview pair as repository secrets.",
      "",
    ].join("\n"));
  },

  async "build credentials revoke"(nest, [slug], flags, out) {
    const project = await findProject(nest, slug);
    if (flags.confirm !== project.slug) {
      throw new UsageError(`Revoking credentials stops GitHub builds that use them. Type the exact project slug: egg build credentials revoke ${project.slug} --confirm ${project.slug}`);
    }
    const data = await nest.revokeBuildCredentials(project.id);
    if (flags.json) return out(json(data));
    out(data.revoked ? `Revoked all build credentials for ${clean(project.slug)}.\n` : `No build credentials were configured for ${clean(project.slug)}.\n`);
  },

  async "hook rotate"(nest, [slug], flags, out) {
    const found = await findProject(nest, slug);
    const data = await nest.rotateDeployHook(found.id, found.name);
    if (flags.json) return out(json(data));
    out(`New deploy hook for ${clean(slug)} (shown only now):\n${clean(data.hook.url)}\n`);
  },

  async "hook revoke"(nest, [slug], flags, out) {
    const found = await findProject(nest, slug);
    const data = await nest.revokeDeployHook(found.id, found.name);
    if (flags.json) return out(json(data));
    out(`Revoked the deploy hook for ${clean(slug)}.\n`);
  },

  async "notify show"(nest, [slug], flags, out) {
    const data = await nest.getNotifications(await projectId(nest, slug));
    if (flags.json) return out(json(data));
    const channel = data.notifications;
    if (!channel.configured || !channel.kind) return out("No notification channel is set.\n");
    out([
      `Channel  ${channel.kind}`,
      `Posts    ${channel.on === "failures" ? "failed deployments only" : channel.on === "all" ? "every deployment" : "unknown"}`,
      "",
    ].join("\n"));
  },

  async "notify test"(nest, [slug], flags, out) {
    const data = await nest.testNotification(await projectId(nest, slug));
    if (flags.json) return out(json(data));
    out(data.sent ? `Sent a test notification for ${clean(slug)}.\n` : `Could not send a test notification for ${clean(slug)}.\n`);
  },

  async "alerts list"(nest, [slug], flags, out) {
    const data = await nest.getAlerts(await projectId(nest, slug));
    if (flags.json) return out(json({ history: data.history }));
    if (data.history.length === 0) return out("No alerts yet.\n");
    out(table(
      ["TYPE", "MUTED", "MESSAGE", "FIRED", "RESOLVED"],
      data.history.map((event) => [event.type, event.muted ? "yes" : "-", clip(clean(event.message), 80), event.firedAt, dash(event.resolvedAt)])
    ));
  },

  async "alerts rules"(nest, [slug], flags, out) {
    const data = await nest.getAlerts(await projectId(nest, slug));
    if (flags.json) return out(json({ settings: data.settings }));
    const settings = data.settings;
    const enabled = Object.entries(settings.channels).filter(([, active]) => active).map(([name]) => name);
    const muted = !settings.mute.active ? "no" : settings.mute.forever ? "until resumed" : `until ${settings.mute.until}`;
    out([
      `Disk      ${settings.diskPct}%`,
      `Memory    ${settings.memoryPct}%`,
      `CPU       ${settings.cpuPct}%`,
      `Down      after ${settings.failuresBeforeDown} failed checks`,
      `Slow      ${settings.slowMs === null ? "off" : `after ${settings.slowMs} ms`}`,
      `Channels  ${enabled.length ? enabled.join(", ") : "none"}`,
      `Muted     ${muted}`,
      "",
    ].join("\n"));
  },

  async "jobs status"(nest, [slug], flags, out) {
    return printJobs(nest, slug, true, flags, out);
  },

  async "jobs list"(nest, [slug], flags, out) {
    return printJobs(nest, slug, Boolean(flags.status), flags, out);
  },

  async "jobs get"(nest, [slug, jobId], flags, out) {
    const data = await nest.listJobs(await projectId(nest, slug), { status: true });
    const job = data.jobs.find((item) => item.id === jobId);
    if (!job) throw new Failure(`No scheduled job "${clean(jobId)}" for ${clean(slug)}.`);
    const status = data.status?.find((item) => item.id === job.id) ?? null;
    const result = { job, status };
    if (flags.json) return out(json(result));
    out([
      `Id          ${job.id}`,
      `Name        ${clean(job.name)}`,
      `Schedule    ${clean(job.schedule)} (${clean(job.timeZone)})`,
      ...job.steps.map((step, index) => `Step ${String(index + 1).padStart(2, "0")}     ${clean(step)}`),
      `Description ${clean(job.description)}`,
      `Enabled     ${job.enabled ? "yes" : "no"}`,
      `Timer       ${status ? (status.armed ? "armed" : "off") : "unknown"}`,
      `State       ${status?.state ?? "unknown"}`,
      `Next run    ${dash(job.nextRunAt)}`,
      `Last end    ${dash(status?.lastEndedAt)}`,
      `Exit code   ${dash(status?.exitCode)}`,
      `Timeout     ${job.timeoutSeconds}s`,
      "",
    ].join("\n"));
  },

  async "jobs create"(nest, [slug], flags, out) {
    if (flags.name === undefined || flags.schedule === undefined || (flags.command === undefined && flags.step === undefined)) {
      throw new UsageError("jobs create needs --name, --schedule and either --command or at least one --step.");
    }
    if (flags.command !== undefined && flags.step !== undefined) throw new UsageError("Pass --command or --step, not both.");
    const data = await nest.createJob(await projectId(nest, slug), {
      name: flags.name,
      schedule: flags.schedule,
      ...(flags.timeZone !== undefined ? { timeZone: flags.timeZone } : {}),
      ...(flags.command !== undefined ? { command: flags.command } : { steps: flags.step }),
    });
    if (flags.json) return out(json(data));
    out(`Created job ${data.job.id} for ${clean(slug)}; ${data.job.enabled ? "its timer is armed" : "it is disabled"}.\n`);
  },

  async "jobs update"(nest, [slug, jobId], flags, out) {
    const changes = {};
    for (const key of ["name", "schedule", "timeZone"]) if (flags[key] !== undefined) changes[key] = flags[key];
    if (flags.command !== undefined && flags.step !== undefined) throw new UsageError("Pass --command or --step, not both.");
    if (flags.command !== undefined) changes.command = flags.command;
    if (flags.step !== undefined) changes.steps = flags.step;
    if (Object.keys(changes).length === 0) throw new UsageError("jobs update needs at least one of --name, --schedule, --time-zone, --command or --step.");
    const data = await nest.updateJob(await projectId(nest, slug), jobId, changes);
    if (flags.json) return out(json(data));
    out(`Updated job ${data.job.id} for ${clean(slug)}.\n`);
  },

  async "jobs pause"(nest, [slug, jobId], flags, out) {
    const data = await nest.updateJob(await projectId(nest, slug), jobId, { enabled: false });
    if (flags.json) return out(json(data));
    out(`Paused job ${data.job.id}; its timer is disabled. A command already running can finish.\n`);
  },

  async "jobs resume"(nest, [slug, jobId], flags, out) {
    const data = await nest.updateJob(await projectId(nest, slug), jobId, { enabled: true });
    if (flags.json) return out(json(data));
    out(`Resumed job ${data.job.id}; its timer is enabled.\n`);
  },

  async "jobs run"(nest, [slug, jobId], flags, out) {
    const data = await nest.runScheduledJob(await projectId(nest, slug), jobId);
    if (flags.json) return out(json(data));
    if (data.runId === null) {
      const state = data.alreadyRunning ? "The saved job is already running" : `Started saved job ${data.jobId}`;
      return out(`${state} for ${clean(slug)}. No run ID was returned; this systemd host may not expose invocation IDs, so run-specific history may be unavailable.\n`);
    }
    out(`${data.alreadyRunning ? "Job already running" : "Started saved job"} ${data.jobId} for ${clean(slug)}. Run ID: ${data.runId}. Use egg jobs runs get ${slug} ${jobId} ${data.runId} to inspect it.\n`);
  },

  async "jobs runs list"(nest, [slug, jobId], flags, out) {
    const data = await nest.listScheduledJobRuns(await projectId(nest, slug), jobId);
    if (flags.json) return out(json(data));
    if (data.runs.length === 0) {
      if (data.invocationIdsSupported === false) return out("This container's systemd version does not expose invocation IDs.\n");
      if (data.journalMarkersInstalled === false) return out("Save this job again to add run markers for future timer firings.\n");
      return out(data.refreshed ? "No retained runs for this job.\n" : "No stored runs; the container could not be reached to refresh history.\n");
    }
    out(table(
      ["RUN ID", "STATE", "STARTED", "ENDED", "EXIT", "EXIT STATUS", "REFRESHED"],
      data.runs.map((run) => [run.runId, run.state, dash(run.startedAt), dash(run.endedAt), dash(run.exitCode), dash(clean(run.exitStatus)), run.refreshed ? "yes" : "no"])
    ));
    if (data.invocationIdsSupported === false) out("This container does not expose IDs for new invocations.\n");
    if (data.journalMarkersInstalled === false) out("Save the job again to mark future timer firings in its journal.\n");
    if (!data.refreshed) out("Live state could not be refreshed; active runs are marked unknown.\n");
  },

  async "jobs runs get"(nest, [slug, jobId, runId], flags, out) {
    const data = await nest.getScheduledJobRun(await projectId(nest, slug), jobId, runId);
    if (flags.json) return out(json(data));
    const run = data.run;
    out([
      `Run ID      ${run.runId}`,
      `State       ${run.state}`,
      `Started     ${dash(run.startedAt)}`,
      `Ended       ${dash(run.endedAt)}`,
      `Exit code   ${dash(run.exitCode)}`,
      `Exit status ${dash(clean(run.exitStatus))}`,
      `Refreshed   ${run.refreshed ? "yes" : "no"}`,
      "",
    ].join("\n"));
  },

  async "jobs runs logs"(nest, [slug, jobId, runId], flags, out) {
    const data = await nest.getScheduledJobRunLogs(await projectId(nest, slug), jobId, runId);
    if (flags.json) return out(json(cleanTree(data)));
    if (data.lines.length === 0) return out(`No retained output for run ${runId}.\n`);
    out(data.lines.map((line) => clean(line)).join("\n") + "\n");
  },

  async "jobs runs cancel"(nest, [slug, jobId, runId], flags, out) {
    const data = await nest.cancelScheduledJobRun(await projectId(nest, slug), jobId, runId);
    if (flags.json) return out(json(data));
    out(`Requested cancellation for run ${data.run.runId}; current state is ${data.run.state}. The job timer remains enabled.\n`);
  },

  async "jobs logs"(nest, [slug, jobId], flags, out) {
    const data = await nest.getScheduledJobLogs(await projectId(nest, slug), jobId);
    if (flags.json) return out(json(data));
    if (data.lines.length === 0) return out(`No recent journal output for job ${jobId}.\n`);
    if (data.runId) out(`Run ID ${data.runId}\n`);
    out(data.lines.map((line) => clean(line)).join("\n") + "\n");
  },

  async "jobs cancel"(nest, [slug, jobId], flags, out) {
    const data = await nest.cancelScheduledJob(await projectId(nest, slug), jobId);
    if (flags.json) return out(json(data));
    const status = data.currentState === "running" ? "Its current command is already running and will continue." : "Any command already running will continue.";
    out(`Disabled future timer runs for job ${data.job.id}. ${status} The job remains saved; re-enable its schedule in the dashboard.\n`);
  },

  async "activity list"(nest, _args, flags, out) {
    const query = {
      kind: flags.kind,
      range: flags.range,
      limit: positiveInteger(flags.limit, "--limit", 100),
      cursor: flags.cursor,
    };
    const data = await nest.getActivity(query);
    if (flags.json) return out(json(data));
    if (data.items.length === 0) return out("No activity in this range.\n");
    out(table(
      ["AT", "KIND", "ACTION", "TARGET", "VIA TOKEN"],
      data.items.map((item) => [
        item.at,
        clean(item.kind),
        clean(item.action || item.label),
        dash(clean(item.target?.name)),
        dash(clean(item.viaToken?.name)),
      ])
    ));
    if (data.nextCursor) out(`Next page: egg activity list --cursor ${clean(data.nextCursor)}\n`);
  },

  async "resources overview"(nest, _args, flags, out) {
    const data = await nest.getResourceOverview({ hours: positiveInteger(flags.hours, "--hours", 168) });
    if (flags.json) return out(json(data));
    const rows = [];
    for (const server of data.servers) {
      const sample = server.latest;
      rows.push([
        "server",
        server.serverId,
        dash(sample?.at),
        sample?.cpuLoad === null || !sample ? "unknown" : sample.cpuLoad.toFixed(2),
        sample?.memUsedMb === null || !sample ? "unknown" : `${sample.memUsedMb}/${sample.memTotalMb} MB`,
        sample?.diskUsedMb === null || !sample ? "unknown" : `${sample.diskUsedMb}/${sample.diskTotalMb} MB`,
      ]);
      for (const project of server.projects) {
        rows.push([
          "service",
          clean(project.slug),
          dash(project.sampledAt),
          `now ${dash(project.cpuNowPercent)}%; peak ${dash(project.cpuPeakPercent)}%`,
          `now ${dash(project.memNowMb)} MB; peak ${dash(project.memPeakMb)} MB`,
          `${project.monitor}; restarts ${dash(project.restarts)}`,
        ]);
      }
    }
    if (rows.length === 0) return out("No resource samples for connected servers.\n");
    out(`Resource samples, newest retained (service peaks cover ${data.hours}h):\n` + table(["KIND", "SERVER / PROJECT", "SAMPLED", "CPU", "MEMORY", "DISK / STATUS"], rows));
  },

  async "resources project"(nest, [slug], flags, out) {
    const data = await nest.getProjectResources(await projectId(nest, slug), { hours: positiveInteger(flags.hours, "--hours", 168) });
    if (flags.json) return out(json(data));
    const resource = data.resources;
    out([
      `Service   ${clean(resource.slug)}`,
      `Monitor   ${resource.monitor}`,
      `Memory    now ${dash(resource.memNowMb)} MB; peak ${dash(resource.memPeakMb)} MB`,
      `CPU       now ${dash(resource.cpuNowPercent)}%; peak ${dash(resource.cpuPeakPercent)}%`,
      `Restarts  ${dash(resource.restarts)}`,
      `Samples   ${resource.points.length}`,
      "",
    ].join("\n"));
  },

  async "resources server"(nest, [serverIdValue], flags, out) {
    const data = await nest.getUsageHistory(serverIdValue, { hours: positiveInteger(flags.hours, "--hours", 168) });
    if (flags.json) return out(json(data));
    if (data.points.length === 0) return out("No retained usage samples for this server.\n");
    out(table(
      ["AT", "CPU LOAD", "MEMORY", "DISK"],
      data.points.map((point) => [
        point.at,
        point.cpu === null ? "unknown" : point.cpu.toFixed(2),
        point.mem === null ? "unknown" : `${Math.round(point.mem * 100)}%`,
        point.disk === null ? "unknown" : `${Math.round(point.disk * 100)}%`,
      ])
    ));
  },

  async "resources service"(nest, [slug], flags, out) {
    const data = await nest.getServiceStatus(await projectId(nest, slug));
    if (flags.json) return out(json(data));
    const status = data.status;
    out([
      `Service   ${clean(slug)}`,
      `State     ${status.state}`,
      `Detail    ${dash(clean(status.detail))}`,
      `Uptime    ${status.uptimeSeconds === null ? "unknown" : `${status.uptimeSeconds}s`}`,
      `Memory    ${status.memoryMb === null ? "unknown" : `${status.memoryMb} MB`}`,
      `CPU time  ${status.cpuSeconds === null ? "unknown" : `${status.cpuSeconds}s`}`,
      `Restarts  ${dash(status.restarts)}`,
      `Health    ${status.http ? `${status.http.code} (${status.http.ms === null ? "time unknown" : `${status.http.ms} ms`})` : "not measured"}`,
      `Checked   ${status.checkedAt}`,
      "",
    ].join("\n"));
  },

  async "workloads list"(nest, [slug], flags, out) {
    const data = await nest.listComposeContainers(await projectId(nest, slug));
    if (flags.json) return out(json(cleanTree(data)));
    if (data.kind === "unsupported") return out(`Compose container listing unavailable: ${data.reason}.\n`);
    if (data.containers.length === 0) return out(`No auxiliary Compose containers for ${clean(slug)}.\n`);
    out(table(
      ["SERVICE", "CONTAINER", "STATE", "HEALTH", "EXIT", "PORTS"],
      data.containers.map((container) => [
        clean(container.service),
        dash(clean(container.name)),
        container.state,
        container.health ?? "not configured",
        dash(container.exitCode),
        container.ports.map((port) => `${port.publishedPort}->${port.targetPort}/${port.protocol}`).join(", ") || "-",
      ])
    ));
    if (data.truncated) out("The listing was capped; use the dashboard to inspect the full Compose stack.\n");
  },

  async "workloads health"(nest, [slug, service], flags, out) {
    const data = await nest.getWorkloadHealth(await projectId(nest, slug), service);
    if (flags.json) return out(json(cleanTree(data)));
    if (data.kind === "unsupported") return out(`Compose workload health unavailable: ${data.reason}.\n`);
    if (data.kind === "egg") {
      out([
        `Service   ${clean(data.service)} (Egg primary service)`,
        `State     ${data.state}`,
        `Health    ${data.health}`,
        `HTTP      ${data.http ? `${data.http.code} (${data.http.ms === null ? "time unknown" : `${data.http.ms} ms`})` : "not measured"}`,
        `Checked   ${data.checkedAt}`,
        "",
      ].join("\n"));
      return;
    }
    out([`Service ${clean(data.service)}: ${data.health}`, table(
      ["CONTAINER", "STATE", "HEALTH", "EXIT", "PORTS"],
      data.containers.map((container) => [
        dash(clean(container.name)),
        container.state,
        container.health ?? "not configured",
        dash(container.exitCode),
        container.ports.map((port) => `${port.publishedPort}->${port.targetPort}/${port.protocol}`).join(", ") || "-",
      ])
    ), ""].join("\n"));
  },

  async "workloads logs"(nest, [slug, service], flags, out) {
    const lines = positiveInteger(flags.lines, "--lines", 200);
    const data = await nest.getWorkloadLogs(await projectId(nest, slug), service, { lines });
    if (flags.json) return out(json(cleanTree(data)));
    if (data.kind === "unsupported") return out(`Compose workload logs unavailable: ${data.reason}.\n`);
    if (data.lines.length === 0) return out(`No recent logs for ${clean(service)}.\n`);
    out(data.lines.map((line) => clean(line)).join("\n") + "\n");
    if (data.truncated) out("Output was capped.\n");
  },

  async "services list"(nest, _args, flags, out) {
    const data = await nest.listProjects();
    if (flags.json) return out(json(data));
    if (data.projects.length === 0) return out("No services yet.\n");
    out(table(
      ["SLUG", "NAME", "STATE", "PORT", "MONITOR", "BRANCH"],
      data.projects.map((project) => [project.slug, clean(project.name), project.state ?? "none", dash(project.listenPort ?? project.port), project.monitor, clean(project.branch)])
    ));
  },

  async "services show"(nest, [slug], flags, out) {
    const found = await findProject(nest, slug);
    const data = await nest.getProject(found.id);
    if (flags.json) return out(json(data));
    out([`Service ${clean(data.project.slug)}`, ...serviceLines(data.project), ""].join("\n"));
  },

  async "services create"(nest, [name], flags, out) {
    if (!flags.server) throw new UsageError("services create needs --server. egg status lists your servers.");
    if (!flags.repo) throw new UsageError("services create needs --repo, a public https repository URL.");
    if (!flags.runtime) throw new UsageError(`services create needs --runtime. One of: ${RUNTIMES.join(", ")}.`);
    if (!/^https:\/\//.test(flags.repo)) throw new UsageError("--repo must be a public https URL, such as https://github.com/owner/name.git.");
    const input = {
      serverId: await serverId(nest, flags.server),
      name,
      repoUrl: flags.repo,
      runtime: oneOf(flags.runtime, "--runtime", RUNTIMES),
    };
    if (flags.slug !== undefined) input.slug = flags.slug;
    if (flags.branch !== undefined) input.productionBranch = flags.branch;
    if (flags.port !== undefined) input.port = portNumber(flags.port);
    if (flags.workload !== undefined) input.workloadKind = oneOf(flags.workload, "--workload", WORKLOAD_KINDS);
    if (flags.mode !== undefined) input.deploymentMode = oneOf(flags.mode, "--mode", DEPLOYMENT_MODES);
    if (flags.buildLocation !== undefined) input.buildLocation = oneOf(flags.buildLocation, "--build-location", BUILD_LOCATIONS);
    if (flags.dockerfile !== undefined) input.dockerfilePath = nullableOption(flags.dockerfile);
    if (flags.composeFile !== undefined) input.composeFilePath = nullableOption(flags.composeFile);
    if (flags.composeService !== undefined) input.composeService = nullableOption(flags.composeService);
    if (flags.containerPort !== undefined) input.containerPort = containerPortOption(flags.containerPort);
    if (flags.rootDir !== undefined) input.rootDir = rootOption(flags.rootDir);
    if (flags.install !== undefined) input.installCommand = nullableOption(flags.install);
    if (flags.build !== undefined) input.buildCommand = nullableOption(flags.build);
    if (flags.start !== undefined) input.startCommand = nullableOption(flags.start);
    if (flags.outputDir !== undefined) input.outputDir = nullableOption(flags.outputDir);
    if (flags.healthPath !== undefined) input.healthPath = healthPathOption(flags.healthPath);
    if (flags.autoDeploy !== undefined) input.autoDeploy = onOff(flags.autoDeploy, "--auto-deploy");
    const data = await nest.createProject(input);
    if (flags.json) return out(json(data));
    out([`Created service ${clean(data.project.slug)}.`, ...serviceLines(data.project), "", `Not deployed yet. Start it with: egg deploy ${data.project.slug}`, ""].join("\n"));
  },

  async "services update"(nest, [slug], flags, out) {
    const changes = {};
    if (flags.branch !== undefined) changes.productionBranch = flags.branch;
    if (flags.runtime !== undefined) changes.runtime = oneOf(flags.runtime, "--runtime", RUNTIMES);
    if (flags.mode !== undefined) changes.deploymentMode = oneOf(flags.mode, "--mode", DEPLOYMENT_MODES);
    if (flags.buildLocation !== undefined) changes.buildLocation = oneOf(flags.buildLocation, "--build-location", BUILD_LOCATIONS);
    if (flags.dockerfile !== undefined) changes.dockerfilePath = nullableOption(flags.dockerfile);
    if (flags.composeFile !== undefined) changes.composeFilePath = nullableOption(flags.composeFile);
    if (flags.composeService !== undefined) changes.composeService = nullableOption(flags.composeService);
    if (flags.containerPort !== undefined) changes.containerPort = containerPortOption(flags.containerPort);
    if (flags.port !== undefined) changes.port = portNumber(flags.port);
    if (flags.rootDir !== undefined) changes.rootDir = rootOption(flags.rootDir);
    if (flags.install !== undefined) changes.installCommand = nullableOption(flags.install);
    if (flags.build !== undefined) changes.buildCommand = nullableOption(flags.build);
    if (flags.start !== undefined) changes.startCommand = nullableOption(flags.start);
    if (flags.outputDir !== undefined) changes.outputDir = nullableOption(flags.outputDir);
    if (flags.healthPath !== undefined) changes.healthPath = healthPathOption(flags.healthPath);
    if (flags.autoDeploy !== undefined) changes.autoDeploy = onOff(flags.autoDeploy, "--auto-deploy");
    if (Object.keys(changes).length === 0) throw new UsageError("Say what to change, such as --branch main or --auto-deploy off. Nothing was sent.");
    const project = await findProject(nest, slug);
    const data = await nest.updateProject(project.id, changes);
    if (flags.json) return out(json(data));
    out([
      `Updated service ${clean(data.project.slug)}. The change reaches the app at the next deploy.`,
      ...(flags.port !== undefined ? ["Update the Nest mapping for its domains if the listening port changed."] : []),
      ...serviceLines(data.project),
      "",
    ].join("\n"));
  },

  async "services delete"(nest, [slug], flags, out) {
    const project = await findProject(nest, slug);
    if (flags.confirm !== project.slug) {
      throw new UsageError(`Type the service's slug to confirm deleting it: egg services delete ${project.slug} --confirm ${project.slug}`);
    }
    const data = await nest.deleteProject(project.id, project.name, { removeFromServer: Boolean(flags.removeFromServer) });
    if (flags.json) return out(json(data));
    out([
      `Deleted service ${clean(project.slug)}. ${RESTORE_HINT}`,
      flags.removeFromServer
        ? "Its service, scheduled jobs, previews and releases were removed from the server too. The shared data folder is kept."
        : "The app and its scheduled jobs keep running on the server, now unmanaged by Egg.",
      "",
    ].join("\n"));
  },

  async "services port"(nest, [slug, rawPort], flags, out) {
    const port = portNumber(rawPort);
    const project = await findProject(nest, slug);
    const data = await nest.updateProject(project.id, { port });
    if (flags.json) return out(json(data));
    out(`Changed service ${clean(data.project.slug)} to listen on port ${port} at the next deploy. Update the Nest mapping for its domains if needed.\n`);
  },

  async "services domains"(nest, [slug], flags, out) {
    const project = await findProject(nest, slug);
    const { domains } = await nest.listDomains();
    const serviceDomains = domains.filter((domain) => domain.projectId === project.id);
    if (flags.json) return out(json({ domains: serviceDomains }));
    if (serviceDomains.length === 0) return out(`No domains attached to ${clean(project.slug)}.\n`);
    out(table(["DOMAIN", "STATUS", "PORT"], serviceDomains.map((domain) => [clean(domain.domain), domain.status, domain.port])));
  },

  async "services expose"(nest, [slug, domainName], flags, out) {
    const project = await findProject(nest, slug);
    const port = project.listenPort ?? project.port;
    if (!Number.isInteger(port) || port < 1) {
      throw new Failure(`Service "${clean(project.slug)}" has no listening port. Set one with egg services port ${project.slug} <port> first.`);
    }
    const data = await nest.addDomain({ serverId: project.serverId, domain: domainName, port, projectId: project.id });
    if (flags.json) return out(json(data));
    const lines = [`Recorded ${clean(data.domain.domain)} in Egg for ${clean(project.slug)}.`];
    for (const step of data.instructions.steps) lines.push(`- ${clean(step)}`);
    if (data.instructions.cname) lines.push(`CNAME ${clean(data.instructions.cname.name)} -> ${clean(data.instructions.cname.value)}`);
    if (data.instructions.txt) lines.push(`TXT ${clean(data.instructions.txt.name)} -> ${clean(data.instructions.txt.value)}`);
    lines.push("Egg does not change the Nest dashboard mapping or DNS.", "");
    out(lines.join("\n"));
  },

  async "services unexpose"(nest, [slug, reference], flags, out) {
    const project = await findProject(nest, slug);
    const domain = await findServiceDomain(nest, project, reference);
    const data = await nest.removeDomain(domain.id);
    if (flags.json) return out(json(data));
    out(`Removed ${clean(domain.domain)} from Egg. Its Nest dashboard mapping and DNS record are unchanged.\n`);
  },

  async "services check"(nest, [slug, reference], flags, out) {
    const project = await findProject(nest, slug);
    const domain = await findServiceDomain(nest, project, reference);
    const data = await nest.verifyDomain(domain.id);
    if (flags.json) return out(json({ domain: domain.domain, ...data }));
    const lines = [`Domain ${clean(domain.domain)}: ${data.status}`];
    if (data.reason) lines.push(`Reason: ${clean(data.reason)}`);
    if (data.app.skipped) {
      lines.push(`App check skipped: ${clean(data.app.reason ?? "not available")}`);
    } else {
      lines.push(`Certificate: ${clean(data.app.certificateLabel)}${data.app.certificateVerified ? " (verified)" : " (not verified)"}`);
      for (const answer of data.app.answers) {
        lines.push(`${answer.ok ? "OK" : "Failed"} ${clean(answer.path)} (${answer.statusCode ?? "no response"}): ${clean(answer.message)}`);
      }
      if (data.app.problem) lines.push(`Problem: ${clean(data.app.problem)}`);
    }
    lines.push("");
    out(lines.join("\n"));
  },

  async status(nest, _args, flags, out, _deps, fail$) {
    const { servers } = await nest.listServers();
    const results = [];
    for (const server of servers) {
      try {
        results.push({ server, usage: (await nest.getServerUsage(server.id)).usage });
      } catch (error) {
        results.push({ server, usage: null, error: describeError(error) });
      }
    }
    if (flags.json) {
      out(json({ servers: results.map((r) => ({ ...r.server, usage: r.usage, ...(r.error ? { error: r.error } : {}) })) }));
    } else if (results.length === 0) {
      out("No servers yet.\n");
    } else {
      for (const r of results) if (r.usage) out(describeUsage(r.server, r.usage));
    }
    const broken = results.filter((r) => r.error);
    if (broken.length > 0) fail$(broken.map((r) => `Could not read ${clean(r.server.host)}: ${r.error}`).join("\n"));
  },
};

function describeError(error) {
  const status = error && typeof error.status === "number" ? error.status : null;
  const code = error && typeof error.code === "string" ? error.code : null;
  const message = error && typeof error.message === "string" ? error.message : String(error);
  const where = status ? `HTTP ${status}, ${code}` : code;
  const wait = error && error.retryAfterSeconds ? ` Try again in ${error.retryAfterSeconds} seconds.` : "";
  return `${message}${where ? ` (${where})` : ""}${wait}`;
}

async function loadClient() {
  // web/package.json has no "type" field, so Node warns once that it reparses the client as
  // an ES module. The warning is noise for someone using the CLI: drop that one warning only.
  const emit = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    const code = typeof rest[0] === "object" && rest[0] !== null ? rest[0].code : rest[1];
    if (code !== "MODULE_TYPELESS_PACKAGE_JSON") emit.call(process, warning, ...rest);
  };
  try {
    return (await import("../src/lib/sdk/egg.ts")).Egg;
  } catch {
    throw new Failure(
      "This Node cannot run the TypeScript client. Use Node 22.18 or newer, or run: npx tsx scripts/egg-cli.mjs <command>"
    );
  } finally {
    process.emitWarning = emit;
  }
}

/**
 * Run the CLI and return the exit code. Everything it touches is passed in, so tests can
 * give it a fake fetch and capture the output: `{ env, fetch, stdout, stderr, sleep, pollMs }`.
 */
export async function run(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const token = (env.EGG_TOKEN ?? "").trim();
  const hide = (text) => (token ? String(text).split(token).join("[hidden]") : String(text));
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const out = (text) => void stdout.write(hide(text));
  const err = (text) => void stderr.write(hide(text.endsWith("\n") ? text : `${text}\n`));
  const full = {
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    pollMs: POLL_MS,
    logPollMs: deps.pollMs ?? LOG_POLL_MS,
    ...deps,
    env,
    token,
    baseUrl: (env.EGG_URL ?? "").trim(),
  };

  const parsed = parseCli(argv);
  if (!parsed.ok) {
    err(`${parsed.message}\n\n${USAGE}`);
    return 2;
  }
  if (parsed.command === "help") {
    out(USAGE);
    return 0;
  }

  if (LOCAL_COMMANDS.has(parsed.command)) {
    // `deps.local` lets tests replace the machine-touching parts of these local commands.
    const local = {
      out,
      env,
      fetch: deps.fetch,
      stdin: deps.stdin,
      stderr: deps.stderr,
      ...deps.local,
    };
    try {
      if (parsed.command === "ui") return await runTerminalUi(local);
      return parsed.command === "start" ? await startEgg({ dev: Boolean(parsed.flags.dev), ...local }) : await doctorCommand(local);
    } catch (error) {
      err(`Error: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  let failure = null;
  try {
    const baseUrl = (env.EGG_URL ?? "").trim();
    if (!token) throw new UsageError("Set EGG_TOKEN to your personal access token (it starts with egg_).");
    if (!baseUrl) throw new UsageError("Set EGG_URL to your Egg address, such as https://deploy.example.com.");
    const Egg = await loadClient();
    const nest = new Egg({ token, baseUrl, fetch: deps.fetch });
    await COMMAND_RUNNERS[parsed.command](nest, parsed.args, parsed.flags, out, full, (message) => {
      failure = message;
    });
  } catch (error) {
    if (error instanceof UsageError) {
      err(error.message);
      return 2;
    }
    if (parsed.flags.json && error && typeof error.status === "number") {
      err(JSON.stringify({ error: { status: error.status, code: error.code, message: error.message } }));
      return 1;
    }
    err(`Error: ${error instanceof Failure ? error.message : describeError(error)}`);
    return 1;
  }
  if (failure) {
    err(`Error: ${failure}`);
    return 1;
  }
  return 0;
}

// ------------------------------------------------------------------ entry point

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  run(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  );
}
