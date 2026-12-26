import { writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { utils } from "ssh2";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NestSession, SshError, shellQuote } from "@/server/ssh/connection";
import { fingerprintOfPublicKey, generateServerKey } from "@/server/ssh/keys";
import { parseProbe, probeIssues, probeSession } from "@/server/ssh/probe";
import { startMockSsh, type MockSsh } from "@/server/test/mock-ssh";

describe("keys", () => {
  it("generates a dedicated ed25519 key with a matching fingerprint", () => {
    const key = generateServerKey("egg:sam-r");
    expect(key.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ egg:sam-r$/);
    expect(key.privateKey).toContain("BEGIN OPENSSH PRIVATE KEY");
    expect(key.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(fingerprintOfPublicKey(key.publicKey)).toBe(key.fingerprint);
  });

  it("never reuses a key", () => {
    expect(generateServerKey("a").publicKey).not.toBe(generateServerKey("a").publicKey);
  });

  // ssh2 strips leading zero bytes from the raw ed25519 public key, which corrupts
  // about 1 key in 256. Every key we hand out must still parse and sign.
  it("always generates a key that parses back, even when the raw key starts with a zero byte", () => {
    for (let i = 0; i < 3000; i++) {
      const key = generateServerKey(`k${i}`);
      expect(fingerprintOfPublicKey(key.publicKey), key.publicKey).toBe(key.fingerprint);
      expect(utils.parseKey(key.privateKey)).not.toBeInstanceOf(Error);
    }
  });
});

describe("writeFile", () => {
  it("refuses a mode that is not octal digits, before anything is sent", async () => {
    const sent: string[] = [];
    const session = Object.create(NestSession.prototype) as NestSession;
    (session as unknown as { exec: (c: string) => Promise<unknown> }).exec = async (c) => {
      sent.push(c);
      return { code: 0, stdout: "", stderr: "" };
    };
    await expect(session.writeFile("/tmp/x", "a", "644; rm -rf ~")).rejects.toBeInstanceOf(SshError);
    await expect(session.writeFile("/tmp/x", "a", "$(id)")).rejects.toBeInstanceOf(SshError);
    expect(sent).toEqual([]);
    await session.writeFile("/tmp/x", "a", "600");
    expect(sent).toHaveLength(1);
  });
});

describe("SSH cancellation while opening a channel", () => {
  it("settles after the server closes a channel opened after cancellation", async () => {
    const session = Object.create(NestSession.prototype) as NestSession;
    const controller = new AbortController();
    const stream = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(),
      signal: () => queueMicrotask(() => stream.emit("close", 1)),
      end: () => {},
    });
    (session as unknown as { client: unknown }).client = {
      exec: (_command: string, callback: (err: null, channel: typeof stream) => void) => {
        controller.abort();
        queueMicrotask(() => callback(null, stream));
      },
    };
    const result = session.exec("test", { signal: controller.signal }).then(
      () => "resolved", () => "canceled"
    );
    expect(await Promise.race([result, new Promise((resolve) => setTimeout(() => resolve("hung"), 200))])).toBe("canceled");
  });
});

describe("shellQuote", () => {
  it("neutralises quotes and metacharacters", () => {
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
    expect(shellQuote("$(rm -rf /)")).toBe("'$(rm -rf /)'");
  });
});

describe("NestSession against a mock Nest", () => {
  let mock: MockSsh;
  let key: ReturnType<typeof generateServerKey>;

  beforeEach(async () => {
    key = generateServerKey("test");
    mock = await startMockSsh({ authorizedKeys: [key.publicKey] });
  });
  afterEach(async () => {
    await mock.stop();
  });

  const connect = (over: Partial<Parameters<typeof NestSession.connect>[0]> = {}) =>
    NestSession.connect({
      host: "127.0.0.1",
      port: mock.port,
      username: "sam-r",
      privateKey: key.privateKey,
      ...over,
    });

  it("connects, runs a command and reports the host key", async () => {
    const s = await connect();
    expect(s.hostKeyFingerprint).toBe(mock.hostKeyFingerprint);
    const r = await s.exec("echo hello && echo oops 1>&2; exit 3");
    expect(r.code).toBe(3);
    expect(r.stdout.trim()).toBe("hello");
    expect(r.stderr.trim()).toBe("oops");
    s.close();
  });

  it("cuts off a command that prints more than the output cap, instead of holding it all in memory", async () => {
    const s = await connect();
    await expect(s.exec("yes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa | head -c 200000", { maxOutputBytes: 10_000 })).rejects.toMatchObject({
      kind: "exec",
    });
    // The connection is still usable afterwards.
    expect((await s.exec("echo ok", { maxOutputBytes: 10_000 })).stdout.trim()).toBe("ok");
    s.close();
  });

  it("streams lines as they arrive", async () => {
    const s = await connect();
    const lines: string[] = [];
    await s.exec("printf 'a\\nb\\nc'", { onLine: (l) => lines.push(l) });
    expect(lines).toEqual(["a", "b", "c"]);
    s.close();
  });

  it("rejects a key the container does not know", async () => {
    const other = generateServerKey("other");
    const error = await connect({ privateKey: other.privateKey }).then(
      () => null,
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(SshError);
    expect(error).toMatchObject({ kind: "auth" });
  });

  it("refuses a changed host key", async () => {
    const wrong = "SHA256:" + "A".repeat(43);
    await expect(connect({ pinnedHostKey: wrong })).rejects.toMatchObject({
      kind: "host-key",
    });
  });

  it("accepts the pinned host key", async () => {
    const s = await connect({ pinnedHostKey: mock.hostKeyFingerprint });
    s.close();
  });

  it("reports network failures clearly", async () => {
    await expect(connect({ port: 1 })).rejects.toBeInstanceOf(SshError);
  });

  it("feeds a script through bash -s without quoting trouble", async () => {
    const s = await connect();
    const r = await s.script(`name="it's a \\"test\\""\necho "$name"`);
    expect(r.stdout.trim()).toBe(`it's a "test"`);
    s.close();
  });

  it("replaces a file in one step, with the asked mode and nothing left behind", async () => {
    const s = await connect();
    await s.exec('mkdir -p "$HOME/w" && printf old > "$HOME/w/f" && ln "$HOME/w/f" "$HOME/w/before"');
    await s.writeFile(`${mock.home}/w/f`, "new é", "600");
    const seen = (await s.exec('cd "$HOME/w" && cat f; echo; cat before; echo; ls -l f | cut -c1-10; ls')).stdout.split("\n");
    // Whoever had the old file open still reads all of it: it was never truncated.
    expect(seen.slice(0, 3)).toEqual(["new é", "old", "-rw-------"]);
    expect(seen.slice(3).filter(Boolean)).toEqual(["before", "f"]);
    s.close();
  });

  it("uploads a file over a plain exec channel", async () => {
    const s = await connect();
    const local = path.join(tmpdir(), `egg-upload-${Date.now()}.bin`);
    writeFileSync(local, Buffer.from([0, 1, 2, 250, 251, 252, 10, 13]));
    await s.uploadFile(local, `${mock.home}/remote.bin`);
    const back = await s.exec(`od -An -tu1 ${mock.home}/remote.bin`);
    expect(back.stdout.trim().split(/\s+/).map(Number)).toEqual([0, 1, 2, 250, 251, 252, 10, 13]);
    s.close();
  });

  it("times out a hung command", async () => {
    const s = await connect();
    await expect(s.exec("sleep 5", { timeoutMs: 300 })).rejects.toMatchObject({
      kind: "timeout",
    });
    s.close();
  });

  it("probes the container", async () => {
    const s = await connect();
    const probe = await probeSession(s);
    expect(probe.home.length).toBeGreaterThan(0);
    expect(probe.has.tar).toBe(true);
    s.close();
  });
});

describe("probe parsing", () => {
  const sample = [
    "uid=0",
    "os=Debian GNU/Linux 12 (bookworm)",
    "arch=x86_64",
    "home=/root",
    "has_systemctl=1",
    "has_node=1",
    "has_npm=1",
    "has_python3=1",
    "has_tar=1",
    "has_curl=1",
    "has_git=0",
    "has_sha256sum=1",
    "node_version=v22.11.0",
    "python_version=Python 3.11.2",
    "cpus=2",
    "mem_total_mb=2048",
    "mem_used_mb=512",
    "disk_total_mb=16384",
    "disk_used_mb=4096",
    "load1=0.42",
    "systemd_state=running",
  ].join("\n");

  it("parses a full report", () => {
    const p = parseProbe(sample);
    expect(p.uid).toBe(0);
    expect(p.os).toContain("Debian");
    expect(p.has.git).toBe(false);
    expect(p.cpus).toBe(2);
    expect(p.load1).toBeCloseTo(0.42);
    expect(probeIssues(p)).toEqual([]);
  });

  it("flags a container without systemd as an error", () => {
    const p = parseProbe(sample.replace("has_systemctl=1", "has_systemctl=0").replace("running", "unavailable"));
    expect(probeIssues(p)).toMatchObject([{ level: "error" }]);
  });

  it("warns on low disk and tolerates missing fields", () => {
    const incomplete = parseProbe("uid=0");
    expect(incomplete.memTotalMb).toBeNull();
    const lowDisk = parseProbe(sample.replace("disk_total_mb=16384", "disk_total_mb=1000").replace("disk_used_mb=4096", "disk_used_mb=900"));
    expect(probeIssues(lowDisk)).toMatchObject([{ level: "warning" }]);
  });
});
