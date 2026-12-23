import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// Every test file gets an isolated in-memory-ish configuration.
process.env.APP_SECRET = "test-secret-test-secret-test-secret-1234";
process.env.LOCAL_MODE_SECRET = "test-local-mode-secret-test-local-mode-secret";
process.env.APP_URL = "http://localhost:3000";
process.env.DEV_LOGIN = "1";
// Tests that do not call useFreshDb() must never touch the developer's own ./data/egg.db,
// whose migrations may be from another branch. Give each test file its own empty database.
if (!process.env.DATABASE_URL) {
  const dir = mkdtempSync(path.join(tmpdir(), "egg-test-db-"));
  process.env.DATABASE_URL = `file:${path.join(dir, "test.db").replaceAll("\\", "/")}`;
}
