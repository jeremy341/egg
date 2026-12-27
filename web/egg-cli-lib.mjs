export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

/** Read the supported small .eggignore subset: trimmed names and paths with *, ** and ? wildcards. */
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

/** `.env` and `.env.<anything>`, except the files that only show which names to set. */
export function isEnvFile(name) {
  return /^\.env(\..*)?$/i.test(name) && !/\.(example|sample|template|dist)$/i.test(name);
}

/** File names ignore case on Windows and macOS, so the patterns do too. */
const PATTERN_FLAGS = process.platform === "win32" || process.platform === "darwin" ? "i" : "";

/**
 * A pattern matches a file or folder of that name or path at any depth, and everything in it.
 * A leading slash limits it to the top folder.
 */
function patternRegex(rawPattern) {
  const anyDepth = /^(\.?[\\/])?(\*\*[\\/])+/;
  const rootOnly = /^[\\/]/.test(rawPattern) && !anyDepth.test(rawPattern);
  const pattern = normalizedPath(rawPattern).replace(anyDepth, "");
  if (!pattern || pattern.startsWith("#")) return null;
  const source = pattern.replace(/\/\*\*\/|\*\*|\*|\?|\[([!^]?)([^\]/]+)\]|[.+^${}()|[\]\\]/g, (token, negate, set) => {
    if (token === "/**/") return "/(?:.*/)?";
    if (token === "**") return ".*";
    if (token === "*") return rootOnly || !pattern.includes("/") ? "[^/]*" : ".*";
    if (token === "?") return "[^/]";
    if (set !== undefined) return `[${negate ? "^" : ""}${set.replace(/[\\^]/g, "\\$&")}]`;
    return `\\${token}`;
  });
  return new RegExp(`${rootOnly ? "^" : "(?:^|/)"}${source}(?:/|$)`, PATTERN_FLAGS);
}

/** Match built-in exclusions and .eggignore patterns against a relative path. */
export function isIgnoredPath(path, patterns = [], { includeEnv = false } = {}) {
  const relative = normalizedPath(path);
  if (!relative) return false;
  const segments = relative.split("/");
  if (segments.some((segment) => segment === ".git" || segment === "node_modules" || (!includeEnv && isEnvFile(segment)))) return true;

  return patterns.some((pattern) => patternRegex(pattern)?.test(relative) === true);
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

/** Make a request that sends a secret value, keeping the value out of any error it raises. */
export async function hidingValue(value, request) {
  try {
    return await request();
  } catch (error) {
    if (value && error instanceof Error) error.message = error.message.split(value).join("[hidden]");
    throw error;
  }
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

/** Log reads share the API's small allowance of 10 a minute, so follow loops pause this long between them. */
export const LOG_POLL_MS = 7000;

/** Run one API read, waiting as long as the server asks each time it answers 429. */
export async function waitOutRateLimit(read, sleep) {
  for (;;) {
    try {
      return await read();
    } catch (error) {
      if (error?.status !== 429) throw error;
      // A sleep that answers false means the caller was told to stop.
      if ((await sleep((error.retryAfterSeconds ?? 60) * 1000)) === false) throw error;
    }
  }
}
