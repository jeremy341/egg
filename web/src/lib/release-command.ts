/**
 * The per-project release command: one shell line that runs once per production deploy, after the
 * build and before the new release goes live (for example, database migrations). This file has no
 * server code, so the API descriptions and the deploy pipeline share one set of numbers and words.
 */

/** The longest a release command may run before it is stopped and the deploy fails. */
export const RELEASE_COMMAND_TIMEOUT_SECONDS = 10 * 60;

/** What the API tells callers about the field. */
export const RELEASE_COMMAND_NOTE =
  "One shell line run once per production deploy after the build and before the new release goes live, for example database migrations. A non-zero exit or a 10-minute timeout fails the deploy and keeps the current release running. Previews and rollbacks never run it. Null means none.";
