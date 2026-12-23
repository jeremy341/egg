import { normalizePath } from "@/server/files-paths";

/** Blocks runtime/build environment files, including symlinks, from file APIs with `secret_file`. */
const RELEASE_ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SECRET_FILE = new RegExp(
  `^(?:(?:current|releases/[^/]+)/\\.env|env/[^/]+|current\\.env|incoming/${RELEASE_ID}\\.buildenv)$`
);

export const SECRET_FILE_CODE = "secret_file";

/** True for a runtime or build environment file. A bad path is rejected separately. */
export function isSecretFile(raw: string): boolean {
  let path: string;
  try {
    path = normalizePath(raw);
  } catch {
    return false; // The file service reports a bad path itself.
  }
  return SECRET_FILE.test(path);
}
