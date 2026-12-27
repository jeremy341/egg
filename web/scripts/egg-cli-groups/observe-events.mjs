import { LOG_POLL_MS, waitOutRateLimit } from "../../egg-cli-lib.mjs";

// CLI group "observe-events". Orchard source files: observe, events, audit.
// Each export is consumed by web/scripts/egg-cli.mjs. Owned by one child at a time.
// commands: registry entries { name, args, options?, required?, description, runner }.
// runners: async (nest, args, flags, out, deps, fail, kit) => void. Use kit for printData, table, clean, dash, json, redactSecrets, UsageError, Failure.
// optionTypes: { "option-name": "flag" | "value" } for options this group adds.
export const commands = [
  {
    name: "observe logs",
    args: ["deployment-id"],
    options: ["level", "search", "tail", "follow"],
    description: "Read and filter recent runtime log lines for a deployment.",
    runner: "observeLogs",
  },
  {
    name: "observe http",
    args: ["deployment-id"],
    description: "Read the HTTP metrics Egg exposes for a deployment.",
    runner: "observeHttp",
  },
  {
    name: "observe errors",
    args: ["deployment-id"],
    options: ["window"],
    description: "Read the anomaly summary for a deployment's project.",
    runner: "observeErrors",
  },
  {
    name: "observe activity",
    args: ["deployment-id"],
    options: ["kinds", "limit", "cursor", "all"],
    description: "Read activity entries that mention a deployment.",
    runner: "observeActivity",
  },
  {
    name: "events tail",
    args: [],
    options: ["types", "since-id"],
    description: "Poll project change feeds for new organization events.",
    runner: "eventsTail",
  },
  {
    name: "audit list",
    args: [],
    options: ["deployment", "action", "limit", "cursor", "all"],
    description: "List organization audit entries with optional filters and paging.",
    runner: "auditList",
  },
];

export const optionTypes = {
  level: "value",
  search: "value",
  tail: "value",
  follow: "flag",
  window: "value",
  kinds: "value",
  limit: "value",
  cursor: "value",
  all: "flag",
  types: "value",
  "since-id": "value",
  deployment: "value",
  action: "value",
};

function positiveInteger(value, name, fallback, maximum, kit) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || (maximum !== undefined && number > maximum)) {
    const range = maximum === undefined ? "a positive integer" : `an integer from 1 to ${maximum}`;
    throw new kit.UsageError(`--${name} must be ${range}.`);
  }
  return number;
}

function splitValues(value) {
  return value === undefined ? [] : value.split(",").map((entry) => entry.trim()).filter(Boolean);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getNextCursor(page) {
  if (!isRecord(page)) return undefined;
  return typeof page.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : undefined;
}

function getItems(page) {
  if (!isRecord(page)) return undefined;
  for (const key of ["items", "entries", "events", "auditLog", "logs"]) {
    if (Array.isArray(page[key])) return page[key];
  }
  return undefined;
}

function combinePages(pages) {
  if (pages.length <= 1) return pages[0];
  const first = pages[0];
  // The audit log sends one page under two names, so every list is joined, not only the first.
  const keys = isRecord(first) ? Object.keys(first).filter((name) => Array.isArray(first[name])) : [];
  if (keys.length === 0) return { pages };
  const joined = keys.map((key) => [key, pages.flatMap((page) => (isRecord(page) && Array.isArray(page[key]) ? page[key] : []))]);
  return { ...first, ...Object.fromEntries(joined), nextCursor: getNextCursor(pages[pages.length - 1]) ?? null };
}

function filterAudit(data, { deployment, action }) {
  if (!isRecord(data) || (!deployment && !action)) return data;
  const wanted = (item) =>
    (!action || item?.action === action) &&
    (!deployment || item?.targetId === deployment || Object.values(item?.meta ?? {}).includes(deployment));
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, Array.isArray(value) ? value.filter(wanted) : value]));
}

async function readPages(load, initialCursor, fetchAll) {
  const pages = [];
  const seen = new Set();
  let cursor = initialCursor;
  for (let pageNumber = 0; pageNumber < (fetchAll ? 100 : 1); pageNumber += 1) {
    pages.push(await load(cursor));
    if (!fetchAll) break;
    const next = getNextCursor(pages[pages.length - 1]);
    if (!next || seen.has(next)) break;
    seen.add(next);
    cursor = next;
  }
  return combinePages(pages);
}

function printGeneric(data, flags, out, deps, kit) {
  return kit.printData(data, flags, deps, out, (visible) => kit.json(visible));
}

function renderActivity(data, kit) {
  const items = getItems(data);
  if (!items) return kit.json(data);
  if (items.length === 0) return "No matching activity entries.\n";
  return kit.table(
    ["TIME", "KIND", "ACTION", "TARGET"],
    items.map((item) => [
      kit.dash(kit.clean(String(item?.at ?? ""))),
      kit.dash(kit.clean(String(item?.kind ?? ""))),
      kit.dash(kit.clean(String(item?.action ?? item?.label ?? ""))),
      kit.dash(kit.clean(String(item?.target?.name ?? ""))),
    ])
  );
}

function matchesDeployment(item, deploymentId) {
  const values = [item?.label, item?.target?.name, ...(Array.isArray(item?.fields) ? item.fields.flatMap((field) => [field?.label, field?.value]) : [])];
  return values.some((value) => typeof value === "string" && value.toLowerCase().includes(deploymentId.toLowerCase()));
}

function filterActivity(data, deploymentId, kinds) {
  if (!isRecord(data) || !Array.isArray(data.items)) return data;
  const wantedKinds = new Set(kinds.map((kind) => kind.toLowerCase()));
  return {
    ...data,
    items: data.items.filter((item) =>
      matchesDeployment(item, deploymentId) && (wantedKinds.size === 0 || wantedKinds.has(String(item?.kind ?? "").toLowerCase()))
    ),
  };
}

function renderLogLines(data, kit) {
  if (!Array.isArray(data?.lines) || data.lines.length === 0) return "No matching deployment log entries.\n";
  return kit.table(
    ["TIME", "LEVEL", "MESSAGE"],
    data.lines.map((line) => [
      kit.dash(kit.clean(String(line?.at ?? ""))),
      kit.dash(kit.clean(String(line?.level ?? ""))),
      kit.clean(String(line?.message ?? line)),
    ])
  );
}

function filterLogLines(lines, { level, search }) {
  const needle = search?.toLowerCase();
  return lines.filter((line) => {
    const message = typeof line?.message === "string" ? line.message : String(line);
    if (needle && !message.toLowerCase().includes(needle)) return false;
    return !level || String(line?.level ?? "").toLowerCase() === level;
  });
}

function durationMilliseconds(value, kit) {
  const match = /^(\d+)(ms|s|m|h|d)$/i.exec(value ?? "1h");
  if (!match) throw new kit.UsageError("--window must be a duration such as 15m or 1h.");
  const factors = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  const duration = Number(match[1]) * factors[match[2].toLowerCase()];
  if (!Number.isSafeInteger(duration) || duration < 60_000) throw new kit.UsageError("--window must be at least one minute.");
  return duration;
}

function auditTable(data, kit) {
  const items = getItems(data);
  if (!items) return kit.json(data);
  if (items.length === 0) return "No audit entries.\n";
  return kit.table(
    ["TIME", "ACTION", "ACTOR"],
    items.map((item) => [
      kit.dash(kit.clean(String(item?.at ?? item?.time ?? item?.createdAt ?? ""))),
      kit.dash(kit.clean(String(item?.action ?? ""))),
      kit.dash(kit.clean(String(item?.actor?.name ?? item?.actor ?? ""))),
    ])
  );
}

export const runners = {
  async observeLogs(nest, [deploymentId], flags, out, deps, _fail, kit) {
    const tail = positiveInteger(flags.tail, "tail", 200, 20000, kit);
    const level = flags.level?.toLowerCase();
    if (level !== undefined && !["info", "warn", "error"].includes(level)) {
      throw new kit.UsageError("--level must be info, warn, or error.");
    }

    // The API returns the oldest lines first, so the last --tail lines are only known after reading every page.
    const read = (after) => waitOutRateLimit(() => nest.getDeploymentLogs(deploymentId, { after, limit: 1000 }), deps.sleep);
    const visibleLines = (value) => filterLogLines(value.lines ?? [], { level, search: flags.search });
    const printLines = (lines) => {
      for (const line of lines) {
        const safe = kit.redactSecrets(line, flags.showSecrets);
        out(flags.json ? kit.json(safe) : `${kit.clean(`${safe.at} ${safe.level} ${safe.message}`)}\n`);
      }
    };
    let after;
    let page;
    /** Read until no page is left, handing each one to `take`. */
    const drain = async (take) => {
      for (;;) {
        const previousAfter = after;
        page = await read(after);
        after = page.nextAfter;
        take(visibleLines(page));
        if (!page.more || after === previousAfter) return;
      }
    };
    let recent = [];
    await drain((lines) => {
      recent = recent.concat(lines).slice(-tail);
    });
    if (!flags.follow) {
      const data = { ...page, lines: recent, more: false };
      return kit.printData(data, flags, deps, out, (visible) => renderLogLines(visible, kit));
    }

    printLines(recent);
    for (;;) {
      if ((await deps.sleep(deps.logPollMs ?? LOG_POLL_MS)) === false) return;
      await drain(printLines);
    }
  },

  async observeHttp(nest, [deploymentId], flags, out, deps, _fail, kit) {
    const data = await nest.getDeploymentHttpMetrics(deploymentId);
    return printGeneric(data, flags, out, deps, kit);
  },

  async observeErrors(nest, [deploymentId], flags, out, deps, _fail, kit) {
    durationMilliseconds(flags.window, kit);
    const deployment = await nest.getDeployment(deploymentId);
    const projectId = deployment?.deployment?.projectId;
    if (typeof projectId !== "string" || !projectId) throw new kit.Failure("Egg did not return the deployment's project id.");
    const data = await nest.getAnomalies(projectId);
    return printGeneric(data, flags, out, deps, kit);
  },

  async observeActivity(nest, [deploymentId], flags, out, deps, _fail, kit) {
    const limit = positiveInteger(flags.limit, "limit", 50, undefined, kit);
    const kinds = splitValues(flags.kinds);
    const query = { limit, ...(flags.cursor ? { cursor: flags.cursor } : {}), ...(kinds.length === 1 ? { kind: kinds[0] } : {}) };
    const page = await readPages((cursor) => nest.getActivity({ ...query, ...(cursor ? { cursor } : {}) }), flags.cursor, Boolean(flags.all));
    const data = filterActivity(page, deploymentId, kinds);
    return kit.printData(data, flags, deps, out, (visible) => renderActivity(visible, kit));
  },

  async eventsTail(nest, _args, flags, out, deps, _fail, kit) {
    const types = splitValues(flags.types).map((kind) => kind.toLowerCase());
    // --since-id is a change feed cursor, "<epoch ms>.<row id>": only entries after that moment are shown.
    const since = /^(\d{1,15})\.\d{1,12}$/.exec(flags.sinceId ?? "");
    if (flags.sinceId !== undefined && !since) {
      throw new kit.UsageError("--since-id needs a change feed cursor, such as the nextCursor of egg api GET /projects/<id>/changes.");
    }
    const sinceMs = since ? Number(since[1]) : -Infinity;
    const { projects } = await nest.listProjects();
    if (projects.length === 0) {
      return kit.printData({ events: [] }, flags, deps, out, () => "No projects have change feeds.\n");
    }
    const seen = new Set();
    for (let first = true; ; first = false) {
      for (const project of projects) {
        const keyOf = (item) => JSON.stringify([project.id, item.time, item.kind, item.summary, item.deploymentId]);
        // Newest first. Older pages are read only while a whole page is new: a burst, or a --since-id replay.
        const fresh = [];
        let cursor;
        do {
          // Every project is one read each round, so many projects can use up the read allowance.
          const page = await waitOutRateLimit(() => nest.getChanges(project.id, { limit: 100, ...(cursor ? { cursor } : {}) }), deps.sleep);
          const items = page.items ?? [];
          const unseen = items.filter((item) => !(Date.parse(item.time) <= sinceMs) && !seen.has(keyOf(item)));
          fresh.push(...unseen);
          cursor = unseen.length === items.length && (since || !first) ? page.nextCursor : null;
        } while (cursor);
        for (const item of fresh.reverse()) {
          seen.add(keyOf(item));
          if (types.length > 0 && !types.includes(String(item.kind).toLowerCase())) continue;
          const safe = kit.redactSecrets({ project: project.slug, ...item }, flags.showSecrets);
          out(flags.json ? kit.json(safe) : `${kit.clean(`${safe.time} ${safe.kind} ${safe.summary}`)}\n`);
        }
      }
      await deps.sleep(deps.pollMs ?? 1000);
    }
  },

  async auditList(nest, _args, flags, out, deps, _fail, kit) {
    const limit = positiveInteger(flags.limit, "limit", 50, undefined, kit);
    const data = await readPages((cursor) => nest.getAuditLog({ limit, ...(cursor ? { cursor } : {}) }), flags.cursor, Boolean(flags.all));
    const note = (flags.deployment || flags.action) && getNextCursor(data)
      ? "Only the entries read so far were filtered; pass --all to search the rest.\n"
      : "";
    return kit.printData(filterAudit(data, flags), flags, deps, out, (visible) => auditTable(visible, kit) + note);
  },
};
