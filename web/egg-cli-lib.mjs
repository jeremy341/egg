export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

/** Read the supported small .eggignore subset: trimmed names and * wildcards. */
export function parseEggignore(contents = "") {
  return String(contents)
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function normalizedPath(value) {
  return String(value ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function patternRegex(pattern) {
  const source = pattern.split("*").map(escapeRegex).join("[^/]*");
  return new RegExp(`^${source}$`);
}

/** Match built-in exclusions and .eggignore names against a relative path. */
export function isIgnoredPath(path, patterns = []) {
  const relative = normalizedPath(path);
  if (!relative) return false;
  const segments = relative.split("/");
  if (segments.some((segment) => segment === ".git" || segment === "node_modules")) return true;

  for (const rawPattern of patterns) {
    const pattern = normalizedPath(rawPattern);
    if (!pattern || pattern.startsWith("#")) continue;
    const matches = patternRegex(pattern);
    if (pattern.includes("/") ? matches.test(relative) : segments.some((segment) => matches.test(segment))) {
      return true;
    }
  }
  return false;
}

/** Count file bytes and stop as soon as the configured archive source limit is crossed. */
export function accountArchiveSize(entries, maxBytes = MAX_ARCHIVE_BYTES) {
  let bytes = 0;
  for (const entry of entries) {
    const size = typeof entry === "number" ? entry : entry?.size;
    if (!Number.isFinite(size) || size < 0) throw new TypeError("Archive file sizes must be non-negative numbers.");
    bytes += size;
    if (bytes > maxBytes) return { bytes, exceedsLimit: true };
  }
  return { bytes, exceedsLimit: false };
}

/** Arguments for tar writing a gzip archive to stdout with no shell interpolation. */
export function buildTarArgs(patterns = []) {
  const custom = patterns
    .map((pattern) => String(pattern).trim())
    .filter((pattern) => pattern.length > 0 && !pattern.startsWith("#"));
  return [
    "-czf",
    "-",
    "--exclude=.git",
    "--exclude=node_modules",
    ...custom.map((pattern) => `--exclude=${pattern}`),
    ".",
  ];
}

/** Return the tail of a new snapshot after its longest overlap with the old tail. */
export function diffLogLines(previous = [], current = []) {
  const before = Array.isArray(previous) ? previous : [];
  const now = Array.isArray(current) ? current : [];
  const maxOverlap = Math.min(before.length, now.length);

  for (let overlap = maxOverlap; overlap > 0; overlap--) {
    let matches = true;
    for (let index = 0; index < overlap; index++) {
      if (before[before.length - overlap + index] !== now[index]) {
        matches = false;
        break;
      }
    }
    if (matches) return now.slice(overlap);
  }

  return now.slice();
}
