/** Paths are relative to `<home>/.egg/<slug>/`: `shared/` is writable only when enabled; `current/`,
 * `releases/`, and `incoming/` stay read-only to protect deployed code. */

export const MAX_PATH_LENGTH = 1024;
/** Text preview and edit cap. */
export const READ_LIMIT = 1024 * 1024;
/** Upload and download cap. */
export const DOWNLOAD_LIMIT = 50 * 1024 * 1024;
export const UPLOAD_LIMIT = DOWNLOAD_LIMIT;
/** Longest single name most filesystems accept. */
export const MAX_SEGMENT_BYTES = 255;

export type PathErrorCode = "bad_path" | "read_only";

export class PathError extends Error {
  constructor(
    message: string,
    readonly code: PathErrorCode = "bad_path",
    readonly status: 400 | 403 = 400
  ) {
    super(message);
    this.name = "PathError";
  }
}

/** Normalize relative paths, dropping `.` segments and rejecting NULs, escapes, empty segments, absolute
 * paths, or paths over 1024 characters. */
export function normalizePath(input: unknown): string {
  if (typeof input !== "string") throw new PathError("Path must be text.");
  if (input.length > MAX_PATH_LENGTH) {
    throw new PathError(`Path is longer than ${MAX_PATH_LENGTH} characters.`);
  }
  if (input.includes("\0")) throw new PathError("Path contains a NUL byte.");
  if (input === "") return "";
  if (input.startsWith("/")) {
    throw new PathError("Path must be relative to the project folder.");
  }
  const kept: string[] = [];
  for (const segment of input.split("/")) {
    if (segment === "") throw new PathError("Path contains an empty segment.");
    if (segment === "..") throw new PathError("Path cannot go up with '..'.");
    if (Buffer.byteLength(segment, "utf8") > MAX_SEGMENT_BYTES) {
      throw new PathError(`A name in the path is longer than ${MAX_SEGMENT_BYTES} bytes.`);
    }
    if (segment === ".") continue;
    kept.push(segment);
  }
  return kept.join("/");
}

export type Area = "root" | "shared" | "current" | "releases" | "incoming" | "other";

export type Scope = {
  /** Normalised path the scope describes. */
  path: string;
  area: Area;
  /** Number of segments (0 for the project folder). */
  depth: number;
  /** New files and folders can be created inside this folder. */
  writable: boolean;
  /** This path itself can be written, renamed or deleted. */
  modifiable: boolean;
  /** This is the live release (`current/`): readable, and refused for every change. */
  liveRelease: boolean;
};

export function scopeOf(input: string): Scope {
  const path = normalizePath(input);
  const segments = path === "" ? [] : path.split("/");
  const first = segments[0];
  const area: Area =
    first === undefined
      ? "root"
      : first === "shared" || first === "current" || first === "releases" || first === "incoming"
        ? first
        : "other";
  const writable = area === "shared";
  return {
    path,
    area,
    depth: segments.length,
    writable,
    // `shared` itself is a fixture of the layout.
    modifiable: writable && segments.length >= 2,
    liveRelease: area === "current",
  };
}

export const READ_ONLY_MESSAGE = "This location is read only. Files in shared/ can be changed.";

export const LIVE_RELEASE_MESSAGE =
  "current/ is the live release and is read only. Changing it would change the code your app runs. Make the change in your repository and deploy, or use shared/ for files that last.";

/**
 * Throws unless `path` itself may be written, created, renamed or deleted:
 * only inside shared/. The live release (current/) gets its own message.
 */
export function assertModifiable(input: string): Scope {
  const scope = scopeOf(input);
  if (scope.liveRelease) throw new PathError(LIVE_RELEASE_MESSAGE, "read_only", 403);
  if (!scope.modifiable) throw new PathError(READ_ONLY_MESSAGE, "read_only", 403);
  return scope;
}

export function parentPath(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

export function baseName(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

export function joinPath(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

/** A single new name (for rename and new folder): one segment, no slash. */
export function assertSimpleName(name: string): string {
  if (typeof name !== "string" || name.trim() === "") throw new PathError("Enter a name.");
  if (name.includes("/")) throw new PathError("A name cannot contain a slash.");
  if (name === "." || name === "..") throw new PathError("That name is not allowed.");
  return normalizePath(name);
}

/** Check resolved paths by whole segments so sibling prefixes cannot pass containment. */
export function isInsideRoot(realRoot: string, realPath: string): boolean {
  const root = realRoot.replace(/\/+$/, "");
  return realPath === root || realPath.startsWith(`${root}/`);
}

/** After resolving links, writes must stay in `shared/`; this prevents links from reaching live code or
 * release/build directories. */
export function isWritableReal(realRoot: string, realPath: string): boolean {
  const root = realRoot.replace(/\/+$/, "");
  return realPath === `${root}/shared` || realPath.startsWith(`${root}/shared/`);
}
