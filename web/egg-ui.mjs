import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildFrame, formatDeploymentAge, statusColor, truncate } from "./egg-ui-lib.mjs";

const ESC = "\u001b";
const RESET = `${ESC}[0m`;
const ALT_SCREEN_ON = `${ESC}[?1049h`;
const ALT_SCREEN_OFF = `${ESC}[?1049l`;
const SHOW_CURSOR = `${ESC}[?25h`;
const HIDE_CURSOR = `${ESC}[?25l`;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function cleanText(value) {
  return truncate(String(value ?? ""), 500);
}

function apiRoot(baseUrl) {
  return `${baseUrl.trim().replace(/\/+$/, "").replace(/\/api\/v1$/, "")}/api/v1`;
}

function displayWidth(stdout) {
  return Math.max(20, Number(stdout.columns) || 80);
}

function displayHeight(stdout) {
  return Math.max(7, Number(stdout.rows) || 24);
}

function fitLine(value, width) {
  const text = truncate(value, width);
  return text + " ".repeat(Math.max(0, width - Array.from(text).length));
}

function deploymentLine(deployment, width, now) {
  const status = cleanText(deployment?.state || "unknown");
  const sha = cleanText(deployment?.sha || "no commit").slice(0, 12);
  const age = formatDeploymentAge(deployment?.createdAt, now);
  const label = `${status.padEnd(10)} ${sha.padEnd(12)} ${age}`;
  return `${statusColor(deployment?.state)}${fitLine(label, width)}${RESET}`;
}

function detailFrame(project, deployments, logs, width, height, options) {
  const now = Date.now();
  const latest = project?.latestDeployment;
  const heading = `Project  ${project?.name || project?.slug || "unknown"} (${project?.slug || "-"})`;
  const facts = `Monitor  ${project?.monitor || "unknown"}   Latest  ${latest?.state || "never deployed"} ${latest ? formatDeploymentAge(latest.createdAt, now) : ""}`;
  const deployList = Array.isArray(deployments) ? deployments.slice(0, 8) : [];
  const logList = Array.isArray(logs) ? logs.slice(-20) : [];
  const content = [
    fitLine(`EGG UI  ${options.baseUrl || ""}  ${options.userHint ? `Connected as ${options.userHint}` : ""}`, width),
    fitLine(heading, width),
    fitLine(facts, width),
    fitLine("Latest deployments  (status / commit / age)", width),
  ];

  if (!deployList.length) content.push(fitLine("  No deployments found.", width));
  else for (const deployment of deployList) content.push(deploymentLine(deployment, width, now));

  content.push(fitLine("Recent logs  (oldest first)", width));
  if (!logList.length) content.push(fitLine("  No log lines available.", width));
  else for (const line of logList) content.push(fitLine(line, width));

  const footer = [fitLine("Esc back   d deploy   r refresh   q quit", width), fitLine(options.message || "", width)];
  const contentHeight = Math.max(0, height - footer.length);
  const visible = content.slice(0, contentHeight);
  while (visible.length < contentHeight) visible.push(" ".repeat(width));
  return `${ESC}[2J${ESC}[H${[...visible, ...footer].join("\r\n")}`;
}

function errorText(error) {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.name === "AbortError") return "Request timed out. Press r to retry.";
  return error instanceof Error ? error.message : String(error);
}

export async function runUi(deps = {}) {
  const env = deps.env ?? process.env;
  const token = String(env.EGG_TOKEN ?? "").trim();
  const baseUrl = String(env.EGG_URL ?? "").trim();
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const fetcher = deps.fetch ?? globalThis.fetch?.bind(globalThis);

  if (!token || !baseUrl) {
    stderr.write("egg ui needs EGG_TOKEN and EGG_URL in the environment.\n");
    return 2;
  }
  if (!fetcher) {
    stderr.write("egg ui needs Node.js with the built-in fetch API (Node 20 or newer).\n");
    return 2;
  }
  if (!stdin.isTTY || !stdout.isTTY || typeof stdin.setRawMode !== "function") {
    stderr.write("egg ui needs an interactive terminal.\n");
    return 2;
  }

  const root = apiRoot(baseUrl);
  const activeControllers = new Set();
  const request = async (path, { method = "GET", body } = {}) => {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), 30_000) : null;
    if (controller) activeControllers.add(controller);
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    try {
      const response = await fetcher(`${root}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller?.signal,
      });
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        // Keep the HTTP status as the useful part when a server sends no JSON.
      }
      if (response.status === 401) throw new ApiError(401, "Unauthorized (401). Check EGG_TOKEN and confirm EGG_URL points to the right Egg instance.");
      if (!response.ok) {
        const message = payload?.error?.message || payload?.message || `Request failed (${response.status}).`;
        throw new ApiError(response.status, cleanText(message));
      }
      return payload;
    } finally {
      if (controller) activeControllers.delete(controller);
      if (timeout) clearTimeout(timeout);
    }
  };

  let identity;
  let projects;
  try {
    [identity, projects] = await Promise.all([request("/me"), request("/projects")]);
  } catch (error) {
    stderr.write(`${errorText(error)}\n`);
    return error instanceof ApiError && error.status === 401 ? 1 : 1;
  }

  let selectedIndex = 0;
  let view = "list";
  let detailProjectId = null;
  let detailProject = null;
  let detailDeployments = [];
  let detailLogs = [];
  let confirmingDeploy = null; // the project named in the pending confirmation
  let refreshingProjects = false;
  let refreshingDetail = false;
  let deploying = false;
  let closing = false;
  let rawMode = false;
  let message = "Connected. Auto-refresh every 5 seconds.";
  let messageTimer = null;
  let refreshTimer = null;
  let escapeTimer = null;
  let inputBuffer = "";
  let resolveRun;
  const runPromise = new Promise((resolvePromise) => {
    resolveRun = resolvePromise;
  });

  const visibleProjects = () => (Array.isArray(projects?.projects) ? projects.projects.slice(0, 200) : []);
  const selectedProject = () => visibleProjects()[selectedIndex] ?? null;
  const options = () => ({
    baseUrl: baseUrl.replace(/\/+$/, "").replace(/\/api\/v1$/, ""),
    userHint: cleanText(identity?.user?.name || identity?.token?.name || "connected"),
    message,
  });

  const restoreTerminal = () => {
    if (closing) return;
    closing = true;
    if (refreshTimer) clearInterval(refreshTimer);
    if (messageTimer) clearTimeout(messageTimer);
    if (escapeTimer) clearTimeout(escapeTimer);
    for (const controller of activeControllers) controller.abort();
    activeControllers.clear();
    stdin.off("data", onInput);
    stdin.off("close", onStdinClose);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (rawMode) {
      try {
        stdin.setRawMode(false);
      } catch {
        // The terminal may already be closing.
      }
      stdin.pause();
      stdout.write(`${SHOW_CURSOR}${ALT_SCREEN_OFF}${RESET}\u001b[?7h`);
    }
    resolveRun(process.exitCode ?? 0);
  };

  const render = () => {
    if (closing) return;
    const width = displayWidth(stdout);
    const height = displayHeight(stdout);
    const frame = view === "detail"
      ? detailFrame(detailProject, detailDeployments, detailLogs, width, height, options())
      : buildFrame(Array.isArray(projects?.projects) ? projects.projects : [], selectedIndex, width, height, options());
    stdout.write(frame);
  };

  const setMessage = (text, duration = 5000) => {
    if (closing) return;
    message = cleanText(text);
    if (messageTimer) clearTimeout(messageTimer);
    messageTimer = duration > 0 ? setTimeout(() => {
      message = "";
      render();
    }, duration) : null;
    render();
  };

  const handleUnauthorized = (error) => {
    process.exitCode = 1;
    restoreTerminal();
    stderr.write(`${errorText(error)}\n`);
  };

  const refreshProjects = async (showToast = false) => {
    if (refreshingProjects || closing) return;
    refreshingProjects = true;
    try {
      const next = await request("/projects");
      // The list is newest first, so a new or deleted project moves rows: keep the same project selected.
      const selectedId = selectedProject()?.id;
      projects = next;
      const found = visibleProjects().findIndex((project) => project.id === selectedId);
      selectedIndex = found >= 0 ? found : Math.min(selectedIndex, Math.max(0, visibleProjects().length - 1));
      if (showToast) setMessage(`Refreshed ${projects?.projects?.length ?? 0} projects.`);
      else render();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return handleUnauthorized(error);
      setMessage(`Refresh failed: ${errorText(error)}`);
    } finally {
      refreshingProjects = false;
    }
  };

  const refreshDetail = async () => {
    if (refreshingDetail || deploying || closing || !detailProjectId) return;
    refreshingDetail = true;
    const requestedId = detailProjectId;
    const projectId = encodeURIComponent(requestedId);
    try {
      const results = await Promise.allSettled([
        request(`/projects/${projectId}`),
        request(`/projects/${projectId}/deployments?limit=8`),
        request(`/projects/${projectId}/logs?lines=80`),
      ]);
      const unauthorized = results.find((result) => result.status === "rejected" && result.reason instanceof ApiError && result.reason.status === 401);
      if (unauthorized) return handleUnauthorized(unauthorized.reason);
      if (requestedId !== detailProjectId) return; // Another project was opened or the view closed.
      const [projectResult, deploymentResult, logResult] = results;
      if (projectResult.status === "fulfilled") detailProject = projectResult.value?.project ?? detailProject;
      if (deploymentResult.status === "fulfilled") detailDeployments = deploymentResult.value?.deployments ?? [];
      if (logResult.status === "fulfilled") detailLogs = logResult.value?.lines ?? [];
      else detailLogs = [`Logs unavailable: ${errorText(logResult.reason)}`];
      if (projectResult.status === "rejected" && deploymentResult.status === "rejected") {
        setMessage(`Detail refresh failed: ${errorText(projectResult.reason)}`);
        return;
      }
      message = logResult.status === "rejected" ? "Deployment data loaded; logs are unavailable." : "";
      render();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return handleUnauthorized(error);
      setMessage(`Detail refresh failed: ${errorText(error)}`);
    } finally {
      refreshingDetail = false;
      if (detailProjectId && detailProjectId !== requestedId) void refreshDetail();
    }
  };

  const deploy = async () => {
    const project = confirmingDeploy;
    confirmingDeploy = null;
    if (!project || deploying) {
      setMessage("No project is selected.");
      return;
    }
    deploying = true;
    setMessage(`Queueing production deploy for ${project.slug}…`, 0);
    try {
      const result = await request(`/projects/${encodeURIComponent(project.id)}/deployments`, { method: "POST", body: {} });
      const deployment = result?.deployment;
      if (detailProjectId === project.id && deployment) {
        detailDeployments = [deployment, ...detailDeployments.filter((item) => item.id !== deployment.id)].slice(0, 8);
      }
      setMessage(`Deployment queued${deployment?.id ? `: ${deployment.id}` : ""}.`, 7000);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return handleUnauthorized(error);
      setMessage(`Deploy failed: ${errorText(error)}`, 7000);
    } finally {
      deploying = false;
      // A project opened while the request ran was not loaded: refreshDetail waits for a deploy.
      if (detailProjectId && detailProjectId !== project.id) void refreshDetail();
    }
  };

  const openSelected = () => {
    const project = selectedProject();
    if (!project) return setMessage("No project is selected.");
    detailProjectId = project.id;
    detailProject = project;
    detailDeployments = [];
    detailLogs = [];
    view = "detail";
    setMessage("Loading deployments and recent logs…", 0);
    void refreshDetail();
  };

  function onSignal(signal) {
    process.exitCode = signal === "SIGINT" ? 130 : 143;
    restoreTerminal();
  }

  function onStdinClose() {
    restoreTerminal();
  }

  const handleKey = (key) => {
    if (closing) return;
    if (key === "ctrl-c" || key === "q") return restoreTerminal();

    if (confirmingDeploy) {
      if (key === "y" || key === "Y") void deploy();
      else if (key === "n" || key === "N" || key === "escape") {
        confirmingDeploy = null;
        setMessage("Deploy canceled.");
      }
      return;
    }

    if (key === "escape") {
      if (view === "detail") {
        view = "list";
        detailProjectId = null;
        detailProject = null;
        message = "";
        render();
      } else {
        restoreTerminal();
      }
      return;
    }

    if (key === "up" || key === "k") {
      if (view === "list") selectedIndex = Math.max(0, selectedIndex - 1);
      render();
    } else if (key === "down" || key === "j") {
      if (view === "list") selectedIndex = Math.min(Math.max(0, visibleProjects().length - 1), selectedIndex + 1);
      render();
    } else if (key === "enter" && view === "list") {
      openSelected();
    } else if (key === "d") {
      const target = view === "detail" ? detailProject : selectedProject();
      if (!target) return setMessage("No project is selected.");
      confirmingDeploy = target;
      setMessage(`Queue a production deployment of ${target.slug}? Press y to confirm or n to cancel.`, 0);
    } else if (key === "r") {
      if (view === "detail") void refreshDetail();
      else void refreshProjects(true);
    }
  };

  const onInput = (chunk) => {
    inputBuffer += String(chunk);
    if (escapeTimer) clearTimeout(escapeTimer);
    while (inputBuffer.length) {
      if (inputBuffer.startsWith(`${ESC}[`)) {
        const match = inputBuffer.match(/^\u001b\[[0-9;]*([A-Za-z~])/);
        if (!match) break;
        inputBuffer = inputBuffer.slice(match[0].length);
        const keys = { A: "up", B: "down", C: "right", D: "left" };
        if (keys[match[1]]) handleKey(keys[match[1]]);
        continue;
      }
      if (inputBuffer[0] === ESC) {
        if (inputBuffer.length === 1) {
          escapeTimer = setTimeout(() => {
            if (inputBuffer === ESC) {
              inputBuffer = "";
              handleKey("escape");
            }
          }, 45);
          break;
        }
        inputBuffer = inputBuffer.slice(1);
        continue;
      }

      const character = inputBuffer[0];
      inputBuffer = inputBuffer.slice(1);
      if (character === "\u0003") handleKey("ctrl-c");
      else if (character === "\r" || character === "\n") handleKey("enter");
      else handleKey(character);
    }
  };

  stdin.setEncoding("utf8");
  stdin.setRawMode(true);
  rawMode = true;
  stdin.resume();
  stdin.on("data", onInput);
  stdin.on("close", onStdinClose);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  stdout.write(`${ALT_SCREEN_ON}${HIDE_CURSOR}\u001b[?7l`);
  render();
  refreshTimer = setInterval(() => {
    if (view === "list") void refreshProjects();
  }, 5000);
  return runPromise;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  runUi().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`${errorText(error)}\n`);
    process.exitCode = 1;
  });
}
