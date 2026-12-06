/**
 * Changed-path filters for auto-deploys: which files a push touched, and
 * whether those paths pass a project's include/exclude watch-path patterns.
 * Pure string work — no database, no GitHub client — so the matching rules can
 * be tested without a repository.
 *
 * Patterns are relative glob paths inside the repository, matched against
 * forward-slash paths: `*` matches within one path segment, `**` across
 * segments, `?` a single character. The include list is a gate (a push must
 * touch at least one pattern, and an empty list matches everything); the
 * exclude list vetoes, and wins over the include list.
 */

/** The project's watch-path rules, or null when it has none. */
export type WatchPaths = { include: string[]; exclude: string[] };

const WATCH_PATH_MAX = 200;

/**
 * Read a watch-path list from stored JSON (a string) or an already-parsed
 * array, dropping anything that is not a usable pattern. Returns [] for null,
 * junk or an empty store.
 */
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

/**
 * The set of repository paths a push touched, or null when the payload does
 * not say. GitHub lists only the newest 20 commits on a push, so a missing or
 * empty commits array is treated as unknown, never as "nothing changed":
 * an unknown change set must not stop a deploy.
 */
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

/**
 * Does one pattern match one repository path? `*` matches within a segment,
 * `**` across segments, `?` a single character. A bare directory name matches
 * only itself; to match everything under a directory write `dir/**`. Matching
 * is case sensitive, like git's default.
 */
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

/**
 * Would a push that touched exactly these paths pass the rules? A path passes
 * when it matches the include gate (vacuously true when there is no gate) and
 * matches no exclude pattern. Excludes win.
 */
export function anyPathWatched(rules: WatchPaths, changed: string[]): boolean {
  return changed.some(
    (file) =>
      (rules.include.length === 0 || rules.include.some((p) => watchPathMatches(p, file))) &&
      !rules.exclude.some((p) => watchPathMatches(p, file))
  );
}
