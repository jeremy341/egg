import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FAKE_S3_KEYS, startFakeS3, type FakeS3 } from "../src/server/test/fake-s3";
import { run } from "./backup-s3.mjs";
import { describeTarget, downloadFile, listObjects, readS3Config, signRequest, uploadFile, type S3Config } from "./s3-lib.mjs";

let fake: FakeS3;
let work: string;

beforeAll(async () => {
  fake = await startFakeS3();
  work = await mkdtemp(path.join(tmpdir(), "egg-s3-test-"));
});

afterAll(async () => {
  await fake.close();
  await rm(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => {});
});

beforeEach(() => {
  fake.objects.clear();
  fake.requests.length = 0;
  fake.refuse = null;
});

function configFor(env: Record<string, string> = fake.env()): S3Config {
  const settings = readS3Config(env);
  if (!settings?.ok) throw new Error("test settings are not usable");
  return settings.config;
}

async function source(name: string, contents = "backup bytes") {
  const file = path.join(work, name);
  await writeFile(file, contents);
  return file;
}

/** The two worked examples in AWS's "Signature Version 4 for Amazon S3" documentation. */
describe("signing", () => {
  const aws = {
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "us-east-1",
    now: new Date("2013-05-24T00:00:00.000Z"),
  };

  it("matches the documented GET Object signature", () => {
    const signed = signRequest({
      ...aws,
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      headers: { Range: "bytes=0-9" },
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    });
    expect(signed.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  it("matches the documented PUT Object signature", () => {
    const signed = signRequest({
      ...aws,
      method: "PUT",
      url: new URL("https://examplebucket.s3.amazonaws.com/test%24file.text"),
      headers: { Date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" },
      payloadHash: "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072",
    });
    expect(signed.authorization).toContain("Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
  });
});

describe("settings", () => {
  it("is off until something is set, and names what is missing without repeating values", () => {
    expect(readS3Config({})).toBeNull();
    expect(readS3Config({ BACKUP_S3_REGION: "auto", BACKUP_S3_PREFIX: "egg" })).toBeNull();
    const half = readS3Config({ BACKUP_S3_SECRET_ACCESS_KEY: "very-secret-value" });
    expect(half).toEqual({ ok: false, problem: "Not set: BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID" });
  });

  it("requires https except on localhost, and refuses a password in the address", () => {
    const base = fake.env();
    expect(readS3Config({ ...base, BACKUP_S3_ENDPOINT: "http://store.example.test" })).toMatchObject({ ok: false, problem: expect.stringContaining("https") });
    expect(readS3Config({ ...base, BACKUP_S3_ENDPOINT: "http://store.example.test", BACKUP_S3_ALLOW_HTTP: "1" })).toMatchObject({ ok: false });
    expect(readS3Config({ ...base, BACKUP_S3_ENDPOINT: "http://localhost:9000" })).toMatchObject({ ok: true });
    expect(readS3Config({ ...base, BACKUP_S3_ENDPOINT: "http://[::1]:9000" })).toMatchObject({ ok: true });
    for (const bad of ["https://user:hunter2@store.example.test", "ftp://store.example.test", "store"]) {
      const settings = readS3Config({ ...base, BACKUP_S3_ENDPOINT: bad });
      expect(settings).toMatchObject({ ok: false });
      expect(JSON.stringify(settings)).not.toContain("hunter2");
    }
    expect(readS3Config({ ...base, BACKUP_S3_PREFIX: "../other" })).toMatchObject({ ok: false });
  });

  it("describes the destination without keys", () => {
    const config = configFor(fake.env({ BACKUP_S3_PREFIX: "/egg/prod/" }));
    expect(config.prefix).toBe("egg/prod/");
    expect(describeTarget(config)).toBe(`${new URL(fake.url).host}/backups/egg/prod`);
  });
});

describe("uploading, listing and downloading", () => {
  it("sends a signed copy under the prefix, then finds and fetches it", async () => {
    const config = configFor(fake.env({ BACKUP_S3_PREFIX: "egg copies/(prod)" }));
    const file = await source("egg-20261224-010000.db.gz");
    await expect(uploadFile(config, "egg-20261224-010000.db.gz", file)).resolves.toEqual({
      key: "egg copies/(prod)/egg-20261224-010000.db.gz",
      bytes: 12,
    });
    expect(fake.objects.get("backups/egg copies/(prod)/egg-20261224-010000.db.gz")?.toString()).toBe("backup bytes");

    await expect(listObjects(config)).resolves.toEqual([
      { key: "egg copies/(prod)/egg-20261224-010000.db.gz", size: 12, modified: "2026-12-24T00:00:00.000Z" },
    ]);

    const destination = path.join(work, "restored.db.gz");
    await downloadFile(config, "egg-20261224-010000.db.gz", destination);
    expect((await readFile(destination)).toString()).toBe("backup bytes");
    await expect(downloadFile(config, "egg-20261224-010000.db.gz", destination)).rejects.toMatchObject({ code: "EEXIST" });
    expect((await readFile(destination)).toString()).toBe("backup bytes");
  });

  it("reports only the status and error code of a refusal", async () => {
    fake.refuse = { status: 403, code: "AccessDenied" };
    const config = configFor();
    // Larger than one chunk, so the refusal can arrive while the body is still being sent.
    const file = await source("large.db.gz", "x".repeat(4 * 1024 * 1024));
    const error = await uploadFile(config, "large.db.gz", file).catch((e: Error) => e);
    expect(error).toMatchObject({ message: "S3 answered HTTP 403 (AccessDenied)", status: 403, code: "AccessDenied" });
    expect(JSON.stringify([String(error), error])).not.toContain(FAKE_S3_KEYS.accessKeyId);

    const destination = path.join(work, "never.db.gz");
    await expect(downloadFile(config, "large.db.gz", destination)).rejects.toThrow("403");
    expect(existsSync(destination)).toBe(false);
  });

  it("says when the endpoint cannot be reached", async () => {
    const stopped = await startFakeS3();
    const config = configFor(stopped.env());
    await stopped.close();
    const file = await source("unreachable.db.gz");
    await expect(uploadFile(config, "unreachable.db.gz", file)).rejects.toThrow("Could not reach the S3 endpoint (ECONNREFUSED)");
  });
});

describe("backup-s3 command", () => {
  const cli = async (argv: string[], env: Record<string, string>, stdin?: Readable) => {
    const lines: string[] = [];
    const code = await run(argv, { env, root: work, stdin, out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) });
    return { code, text: lines.join("\n") };
  };

  it("uploads from a file or from stdin, lists, and downloads", async () => {
    const file = await source("egg-20261224-020000.db.gz", "from a file");
    expect((await cli(["put", file], fake.env())).code).toBe(0);
    expect((await cli(["put", "--stdin", "egg-20261224-030000.db.gz"], fake.env(), Readable.from([Buffer.from("from stdin")]))).code).toBe(0);
    expect(fake.objects.get("backups/egg/egg-20261224-030000.db.gz")?.toString()).toBe("from stdin");

    fake.objects.set("backups/egg/notes.txt", Buffer.from("not a backup"));
    const list = await cli(["list"], fake.env());
    expect(list.text).toContain("egg-20261224-020000.db.gz  11 bytes");
    expect(list.text).not.toContain("notes.txt");

    const destination = path.join(work, "from-cli.db.gz");
    expect((await cli(["get", "egg-20261224-030000.db.gz", destination], fake.env())).code).toBe(0);
    expect((await readFile(destination)).toString()).toBe("from stdin");
  });

  it("reads missing settings from .env, and never prints a key", async () => {
    const env = fake.env();
    await writeFile(path.join(work, ".env"), Object.entries(env).map(([k, v]) => `${k}="${v}"`).join("\n"));
    try {
      expect((await cli(["list"], {})).code).toBe(0);
      fake.refuse = { status: 500, code: "InternalError" };
      const failed = await cli(["list"], {});
      expect(failed).toEqual({ code: 1, text: "S3 answered HTTP 500 (InternalError)" });
    } finally {
      await rm(path.join(work, ".env"), { force: true });
    }
    const off = await cli(["list"], {});
    expect(off).toMatchObject({ code: 1, text: expect.stringContaining("not set up") });
  });

  it("refuses names that are not backups", async () => {
    expect((await cli(["get", "../egg.db.gz"], fake.env())).code).toBe(2);
    expect((await cli(["put", await source("notes.txt")], fake.env())).code).toBe(2);
    expect((await cli(["remove", "egg-20261224-010000.db.gz"], fake.env())).code).toBe(2);
    expect(fake.requests).toHaveLength(0);
  });
});
