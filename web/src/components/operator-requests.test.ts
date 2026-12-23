import { describe, expect, it } from "vitest";
import { driftDeployBody, lifecycleBody, recoveryBody } from "@/components/operator-requests";

const HOLDER = "0f8c1a2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const SHA = "a".repeat(40);

describe("lifecycle request bodies", () => {
  it("sends only the action for start, stop and restart", () => {
    expect(lifecycleBody("stop")).toEqual({ ok: true, value: { action: "stop" } });
    expect(lifecycleBody("start")).toEqual({ ok: true, value: { action: "start" } });
    expect(lifecycleBody("restart")).toEqual({ ok: true, value: { action: "restart" } });
  });

  it("accepts the inclusive limits for memory and CPU", () => {
    expect(lifecycleBody("scale", { memoryMb: "128", cpuPercent: "1" })).toEqual({
      ok: true,
      value: { action: "scale", memoryMb: 128, cpuPercent: 1 },
    });
    expect(lifecycleBody("scale", { memoryMb: "32768", cpuPercent: "6400" })).toMatchObject({ ok: true });
  });

  it("refuses values outside the server's range, with the range in the message", () => {
    const low = lifecycleBody("scale", { memoryMb: "127" });
    expect(low).toEqual({ ok: false, error: "Memory must be from 128 to 32768 MB." });
    expect(lifecycleBody("scale", { cpuPercent: "6401" })).toEqual({
      ok: false,
      error: "CPU must be from 1 to 6400 percent.",
    });
  });

  it("refuses non-integers and signs instead of rounding them", () => {
    expect(lifecycleBody("scale", { memoryMb: "512.5" }).ok).toBe(false);
    expect(lifecycleBody("scale", { memoryMb: "-512" }).ok).toBe(false);
    expect(lifecycleBody("scale", { memoryMb: "1e3" }).ok).toBe(false);
  });

  it("requires at least one limit, and omits a blank one rather than sending it", () => {
    expect(lifecycleBody("scale", { memoryMb: " ", cpuPercent: "" })).toEqual({
      ok: false,
      error: "Set a memory or CPU limit to scale this deployment.",
    });
    const onlyCpu = lifecycleBody("scale", { memoryMb: "", cpuPercent: "200" });
    expect(onlyCpu).toEqual({ ok: true, value: { action: "scale", cpuPercent: 200 } });
    expect(onlyCpu.ok && "memoryMb" in onlyCpu.value).toBe(false);
  });

  it("only ever produces keys the strict server schema accepts", () => {
    const allowed = new Set(["action", "memoryMb", "cpuPercent"]);
    const result = lifecycleBody("scale", { memoryMb: "512", cpuPercent: "100" });
    expect(result.ok).toBe(true);
    if (result.ok) for (const key of Object.keys(result.value)) expect(allowed.has(key)).toBe(true);
  });
});

describe("recovery request body", () => {
  const lock = { workerId: "worker-1", holder: HOLDER, lockAt: "2026-12-18T10:00:00.000Z", workerStoppedConfirmed: true };

  it("builds the exact body the recovery schema expects", () => {
    expect(recoveryBody(lock)).toEqual({
      ok: true,
      value: {
        confirm: true,
        workerStoppedConfirmed: true,
        workerId: "worker-1",
        holder: HOLDER,
        lockAt: "2026-12-18T10:00:00.000Z",
      },
    });
  });

  it("refuses to build without the stopped-worker confirmation", () => {
    const result = recoveryBody({ ...lock, workerStoppedConfirmed: false });
    expect(result.ok).toBe(false);
  });

  it("refuses a lock with no worker, a non-UUID holder or no timestamp", () => {
    expect(recoveryBody({ ...lock, workerId: null }).ok).toBe(false);
    expect(recoveryBody({ ...lock, holder: "not-a-uuid" }).ok).toBe(false);
    expect(recoveryBody({ ...lock, holder: null }).ok).toBe(false);
    expect(recoveryBody({ ...lock, lockAt: "yesterday" }).ok).toBe(false);
    expect(recoveryBody({ ...lock, lockAt: null }).ok).toBe(false);
  });
});

describe("repository reconcile body", () => {
  it("sends confirm and the exact commit", () => {
    expect(driftDeployBody(SHA)).toEqual({ ok: true, value: { confirm: true, expectedSha: SHA } });
  });

  it("refuses a missing or malformed commit", () => {
    expect(driftDeployBody(null).ok).toBe(false);
    expect(driftDeployBody("abc123").ok).toBe(false);
    expect(driftDeployBody("g".repeat(40)).ok).toBe(false);
  });
});
