import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import * as tar from "tar";
import type { FetchInit, FetchResponse } from "../src/lib/sdk/egg";
import { run } from "./egg-cli.mjs";

/** Windows ships bsdtar, Git for Windows ships GNU tar: run the real one of each that is here. */
const tarDirectories: [string, string | null][] =
  process.platform === "win32"
    ? (
        [
          ["bsdtar", join(process.env.SystemRoot ?? "C:\\Windows", "System32")],
          ["GNU tar", join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin")],
        ] as [string, string][]
      ).filter(([, directory]) => existsSync(join(directory, "tar.exe")))
    : [["system tar", null]];

const folders: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function project(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "egg-up-test-"));
  folders.push(root);
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
  return root;
}

function reply(status: number, body: unknown): FetchResponse {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => text };
}

async function up(root: string, answer: (init: FetchInit) => Promise<FetchResponse> | FetchResponse, options: string[] = []) {
  vi.spyOn(process, "cwd").mockReturnValue(root);
  let archive: Buffer | undefined;
  let err = "";
  const code: number = await run(["up", "my-app", "--json", ...options], {
    env: { EGG_TOKEN: "egg_upload_test_token", EGG_URL: "https://egg.example.com" },
    fetch: async (url: string, init: FetchInit) => {
      if (init.method === "GET") return reply(200, { projects: [{ id: "p_1", slug: "my-app" }] });
      archive = init.body as unknown as Buffer;
      return answer(init);
    },
    stdout: { isTTY: true, write: () => {} },
    stderr: { write: (value: string) => void (err += value) },
  });
  return { code, err, archive };
}

const queued = () => reply(201, { deploymentId: "dep_1" });

async function packedFiles(archive: Buffer) {
  const files: string[] = [];
  await tar.list({
    input: Readable.from([gunzipSync(archive)]),
    onEntry: (entry: tar.ReadEntry) => {
      if (entry.type !== "Directory") files.push(entry.path.replace(/^\.\//, ""));
    },
  } as unknown as Parameters<typeof tar.list>[0]);
  return files.sort();
}

describe.each(tarDirectories)("egg up with %s", (_name, directory) => {
  it("uploads only what .eggignore and the .env default allow", async () => {
    if (directory) vi.stubEnv("PATH", directory);
    const excluded = [
      ".env",
      ".env.local",
      "apps/api/.env.production",
      ".git/config",
      "node_modules/dep/index.js",
      "secrets/db.txt",
      "apps/api/secrets/key.txt",
      "dist/bundle.js",
      "private.txt",
      "config/local.json",
      "apps/web/config/local.json",
      "cache-dir/a",
      "apps/cache-dir/b",
      "key1.pem",
      "token7.txt",
    ];
    const kept = [
      ".env.example",
      "apps/api/.env.local.example",
      "docs/private.txt",
      "src/index.js",
      "src/é ünï.txt",
      "-dash and space.txt",
    ];
    const root = project({
      ...Object.fromEntries([...excluded, ...kept].map((path) => [path, "x"])),
      ".eggignore": ["/.env", "secrets/", "dist/", "/private.txt", "config/local.json", "**/cache-dir", "key?.pem", "token[0-9].txt"].join("\n"),
    });

    const result = await up(root, queued);

    expect(result.code, result.err).toBe(0);
    expect(await packedFiles(result.archive!)).toEqual([...kept, ".eggignore"].sort());
  });
});

describe("egg up and .env files", () => {
  it("names the ones it leaves out, and uploads them with --include-env", async () => {
    const files = { ".env.production": "x", ".env": "x", "index.js": "x", ".eggignore": "/.env" };

    const without = await up(project(files), queued);
    expect(await packedFiles(without.archive!)).toEqual([".eggignore", "index.js"]);
    expect(without.err).toContain(".env.production");

    // An explicit .eggignore entry still wins.
    const included = await up(project(files), queued, ["--include-env"]);
    expect(await packedFiles(included.archive!)).toEqual([".eggignore", ".env.production", "index.js"]);
  });

  it("reads a UTF-16 .eggignore, as Windows PowerShell writes it", async () => {
    const root = project({ "secrets/db.txt": "x", "index.js": "x" });
    writeFileSync(join(root, ".eggignore"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("secrets/\r\n", "utf16le")]));

    const result = await up(root, queued);

    expect(await packedFiles(result.archive!)).toEqual([".eggignore", "index.js"]);
  });
});

describe("egg up waiting for Egg", () => {
  it("does not give up on an upload after 30 seconds", async () => {
    const root = project({ "index.js": "x" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const result = await up(root, async (init) => {
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      if (init.signal?.aborted) throw new Error("aborted");
      return queued();
    });

    expect(result.code, result.err).toBe(0);
  });

  it("warns that a timed-out upload may still have been queued", async () => {
    const root = project({ "index.js": "x" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const result = await up(root, async (init) => {
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      if (init.signal?.aborted) throw new Error("aborted");
      return queued();
    });

    expect(result.code).toBe(1);
    expect(result.err).toContain("egg deployments list my-app");
  });
});
