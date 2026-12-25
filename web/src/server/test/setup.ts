import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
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
  // `pnpm test` removes its whole temp folder. This also covers running vitest directly.
  afterAll(() => {
    delete process.env.DATABASE_URL;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows keeps an open SQLite file locked until the worker exits.
    }
  });
}
