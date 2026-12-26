import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

// Pure logic and static component markup. These files can share a worker's module cache: the icon barrel
// and React are then imported once per worker instead of once per file, which was most of their run time.
const UNIT_FOLDERS = ["src/lib", "src/components"];
// A file that replaces a module, a global or the clock cannot share that cache, because what it replaced
// stays cached for the next file. Such a file runs isolated with the server tests.
const NEEDS_ISOLATION = /\bvi\.(mock|doMock|stubGlobal|stubEnv|useFakeTimers)\(|test\/kept-page/;
const testFiles = UNIT_FOLDERS.flatMap((folder) =>
  readdirSync(path.resolve(__dirname, folder), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".test.ts"))
    .map((file) => `${folder}/${file.replaceAll("\\", "/")}`),
);
const UNITS = testFiles.filter((file) => !NEEDS_ISOLATION.test(readFileSync(path.resolve(__dirname, file), "utf8")));

export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  test: {
    environment: "node",
    setupFiles: ["src/server/test/setup.ts"],
    // Ten files drive the mock Nest, and every command they run is a wsl.exe process that
    // costs real CPU. One worker per core (11 here) starved those commands: with 11 workers
    // the full run failed 2 to 16 deploy tests by timeout, with 6 it still failed jobs.test,
    // with 4 it passed. The suite is only ~40s slower than at 11 workers.
    maxWorkers: 4,
    // Setup hooks create a database and a mock SSH host, which can take a while when
    // every test file runs at once on a busy machine.
    testTimeout: 20000,
    hookTimeout: 60000,
    projects: [
      {
        extends: true,
        test: {
          name: "units",
          include: UNITS,
          isolate: false,
          deps: { optimizer: { ssr: { enabled: true, include: ["@phosphor-icons/react", "@phosphor-icons/react/dist/ssr"] } } },
        },
      },
      {
        extends: true,
        test: {
          name: "server",
          include: ["src/**/*.test.ts", "scripts/**/*.test.ts", "scripts/**/*.test.mjs"],
          exclude: [...configDefaults.exclude, ...UNITS],
          // Holds one WSL session open for the whole run so the distro is never cold-started mid-test.
          globalSetup: ["src/server/test/global-setup.ts"],
        },
      },
    ],
  },
});
