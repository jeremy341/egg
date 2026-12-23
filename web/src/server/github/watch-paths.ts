/** Match repository-relative paths against include/exclude globs: `*` stays within a segment, `**`
 * crosses segments, `?` matches one character, and excludes take precedence. */

/** The project's watch-path rules, or null when it has none. */
export type WatchPaths = { include: string[]; exclude: string[] };

const WATCH_PATH_MAX = 200;

/** Parse stored watch-path JSON and keep usable patterns; invalid or empty input returns []. */
export function parseWatchPaths(raw: unknown): string[] {
  let list: unknown = raw;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return [];
    try {
      list = JSON.parse(text);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const p = normalizePattern(item);
    if (p && p.length <= WATCH_PATH_MAX && !out.includes(p)) out.push(p);
  }
  return out;
}

function normalizePattern(pattern: string): string {
  let p = pattern.replaceAll("\\", "/").trim();
  while (p.startsWith("./")) p = p.slice(2);
  while (p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

/**
 * The project's watch-path rules, or null when both lists are empty (no
 * filtering at all). Both fields are stored as JSON strings in the database.
 */
export function watchPathsOf(project: {
  watchPathsInclude?: string | null;
  watchPathsExclude?: string | null;
}): WatchPaths | null {
  const include = parseWatchPaths(project.watchPathsInclude);
  const exclude = parseWatchPaths(project.watchPathsExclude);
  if (include.length === 0 && exclude.length === 0) return null;
  return { include, exclude };
}

/** Return touched paths, or null when the payload is unknown; never treat missing commit details as no changes. */
export function changedPathsFromPush(
  commits: unknown
): string[] | null {
  if (!Array.isArray(commits) || commits.length === 0) return null;
  const paths = new Set<string>();
  for (const commit of commits) {
    if (!commit || typeof commit !== "object") continue;
    for (const key of ["added", "removed", "modified"] as const) {
      const list = (commit as Record<string, unknown>)[key];
      if (!Array.isArray(list)) continue;
      for (const file of list) {
        if (typeof file !== "string" || file === "") continue;
        const p = normalizePattern(file);
        if (p) paths.add(p);
      }
    }
  }
  return [...paths];
}

/** Match git-style case-sensitive globs: `*` stays within a segment, `**` crosses segments, and `?` matches one character. */
export function watchPathMatches(pattern: string, path: string): boolean {
  const p = normalizePattern(pattern);
  const f = normalizePattern(path);
  if (!p || !f) return false;
  return globToRegExp(p).test(f);
}

function globToRegExp(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const rest = pattern.slice(i);
    if (rest.startsWith("**/")) {
      re += "(?:.*/)?";
      i += 2;
    } else if (rest.startsWith("**")) {
      re += ".*";
      i++;
    } else if (pattern[i] === "*") {
      re += "[^/]*";
    } else if (pattern[i] === "?") {
      re += "[^/]";
    } else {
      re += pattern[i]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

/** Pass when a path meets the include gate and no exclude pattern; excludes take precedence. */
export function anyPathWatched(rules: WatchPaths, changed: string[]): boolean {
  return changed.some(
    (file) =>
      (rules.include.length === 0 || rules.include.some((p) => watchPathMatches(p, file))) &&
      !rules.exclude.some((p) => watchPathMatches(p, file))
  );
}
