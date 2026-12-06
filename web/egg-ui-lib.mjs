const RESET = "\u001b[0m";

const STATUS_LABELS = {
  up: "UP",
  down: "DOWN",
  unknown: "?",
};

function safeText(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

function padCell(value, width) {
  const text = truncate(value, width);
  return text + " ".repeat(Math.max(0, width - Array.from(text).length));
}

function statusLabel(state) {
  return STATUS_LABELS[String(state ?? "").toLowerCase()] ?? STATUS_LABELS.unknown;
}

function coloredStatus(state, width) {
  const label = truncate(statusLabel(state), width);
  return `${statusColor(state)}${padCell(label, width)}${RESET}`;
}

function fitLine(value, width) {
  const text = truncate(value, width);
  return text + " ".repeat(Math.max(0, width - Array.from(text).length));
}

/** Truncate text to a terminal-cell approximation (Unicode code points) with an ellipsis. */
export function truncate(value, width) {
  const text = safeText(value);
  const limit = Math.max(0, Math.floor(Number(width) || 0));
  const characters = Array.from(text);
  if (characters.length <= limit) return text;
  if (limit === 0) return "";
  if (limit === 1) return "…";
  return `${characters.slice(0, limit - 1).join("")}…`;
}

/** ANSI foreground color for the three monitor states exposed by the API. */
export function statusColor(state) {
  switch (String(state ?? "").toLowerCase()) {
    case "up":
      return "\u001b[32m";
    case "down":
      return "\u001b[31m";
    default:
      return "\u001b[90m";
  }
}

/** Format an ISO date (or timestamp) as a compact relative deployment age. */
export function formatDeploymentAge(createdAt, now = Date.now()) {
  if (createdAt === null || createdAt === undefined || createdAt === "") return "never";
  const timestamp = createdAt instanceof Date ? createdAt.getTime() : typeof createdAt === "number" ? createdAt : Date.parse(String(createdAt));
  const current = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(timestamp) || !Number.isFinite(current)) return "unknown";

  const elapsed = Math.max(0, current - timestamp);
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const weeks = Math.floor(days / 7);
  if (weeks < 52) return `${weeks}w ago`;
  return `${Math.floor(days / 365)}y ago`;
}

/** Format one project into a width-bounded table row. */
export function formatProjectRow(project, width, now = Date.now()) {
  const rowWidth = Math.max(0, Math.floor(Number(width) || 0));
  if (rowWidth === 0) return "";

  const name = safeText(project?.name || project?.slug || "(unnamed)");
  const slug = safeText(project?.slug || "-");
  const state = project?.monitor ?? "unknown";
  const label = statusLabel(state);
  const age = formatDeploymentAge(project?.latestDeployment?.createdAt, now);

  if (rowWidth < 18) {
    const stateWidth = Math.min(rowWidth, Math.max(1, label.length));
    const separator = rowWidth > stateWidth ? 1 : 0;
    const nameWidth = Math.max(0, rowWidth - stateWidth - separator);
    const prefix = nameWidth ? `${padCell(name, nameWidth)} ` : "";
    return `${prefix}${coloredStatus(state, stateWidth)}`;
  }

  if (rowWidth < 43) {
    const stateWidth = 4;
    const contentWidth = rowWidth - stateWidth - 4;
    const nameWidth = Math.max(1, Math.floor(contentWidth * 0.45));
    const slugWidth = Math.max(0, contentWidth - nameWidth);
    return `${padCell(name, nameWidth)}  ${padCell(slug, slugWidth)}  ${coloredStatus(state, stateWidth)}`;
  }

  const stateWidth = 6;
  const ageWidth = 9;
  const contentWidth = rowWidth - stateWidth - ageWidth - 6;
  const nameWidth = Math.max(1, Math.floor(contentWidth * 0.45));
  const slugWidth = Math.max(0, contentWidth - nameWidth);
  return `${padCell(name, nameWidth)}  ${padCell(slug, slugWidth)}  ${coloredStatus(state, stateWidth)}  ${padCell(age, ageWidth)}`;
}

/** Build the bounded, full-screen project list frame. */
export function buildFrame(projects, selectedIndex, width, height, options = {}) {
  const frameWidth = Math.max(0, Math.floor(Number(width) || 0));
  const frameHeight = Math.max(0, Math.floor(Number(height) || 0));
  if (!frameHeight) return "\u001b[2J\u001b[H";

  const listed = Array.isArray(projects) ? projects.slice(0, 200) : [];
  const selected = Math.min(Math.max(0, Math.floor(Number(selectedIndex) || 0)), Math.max(0, listed.length - 1));
  const visibleRows = Math.max(0, frameHeight - 5);
  const first = visibleRows > 0 ? Math.max(0, Math.min(selected - visibleRows + 1, listed.length - visibleRows)) : 0;
  const lines = [
    fitLine(`EGG UI  ${options.baseUrl || ""}  ${options.userHint ? `Connected as ${options.userHint}` : ""}`, frameWidth),
    fitLine(listed.length === 200 && (projects?.length ?? 0) > 200 ? `Projects (first 200 of ${projects.length})` : `Projects (${projects?.length ?? 0})`, frameWidth),
    fitLine("  NAME  SLUG  MONITOR  LAST DEPLOY", frameWidth),
  ];

  if (!listed.length && visibleRows > 0) {
    lines.push(fitLine("  No projects found.", frameWidth));
  } else {
    for (let offset = 0; offset < visibleRows; offset += 1) {
      const index = first + offset;
      if (index >= listed.length) {
        lines.push(" ".repeat(frameWidth));
        continue;
      }
      const marker = index === selected ? "> " : "  ";
      lines.push(`${marker}${formatProjectRow(listed[index], Math.max(0, frameWidth - 2))}`);
    }
  }

  lines.push(fitLine("↑/↓ or j/k move   Enter open   d deploy   r refresh   q quit", frameWidth));
  lines.push(fitLine(options.message || "", frameWidth));
  return `\u001b[2J\u001b[H${lines.slice(0, frameHeight).join("\r\n")}`;
}
