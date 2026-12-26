import { afterEach, describe, expect, it, vi } from "vitest";
import { DOWNLOAD_SLOTS, DOWNLOAD_SLOTS_PER_USER, downloadBody, takeDownloadSlot } from "@/server/download-slots";

const releases: (() => void)[] = [];
const take = (user: string) => {
  const release = takeDownloadSlot(user);
  releases.push(release);
  return release;
};
const refused = (user: string) => {
  try {
    take(user)();
    return false;
  } catch (error) {
    expect(error).toMatchObject({ status: 429, code: "download_busy" });
    return true;
  }
};

afterEach(() => {
  for (const release of releases.splice(0)) release();
  vi.useRealTimers();
});

const big = () => Buffer.alloc(300 * 1024, 7);

describe("download slots", () => {
  it("limit how many files one person, and everyone together, can hold at once", () => {
    for (let i = 0; i < DOWNLOAD_SLOTS_PER_USER; i++) take("sam");
    expect(refused("sam")).toBe(true);
    for (let i = DOWNLOAD_SLOTS_PER_USER; i < DOWNLOAD_SLOTS; i++) take("kim");
    expect(refused("ada")).toBe(true);
    releases[0]();
    releases[0]();
    expect(refused("ada")).toBe(false);
  });

  it("is held until the whole file has been read", async () => {
    const release = vi.fn();
    const reader = downloadBody(big(), release).getReader();
    const first = await reader.read();
    expect(release).not.toHaveBeenCalled();

    let size = first.value!.length;
    for (let part = await reader.read(); !part.done; part = await reader.read()) size += part.value.length;
    expect(size).toBe(big().length);
    expect(release).toHaveBeenCalled();
  });

  it("is freed when the browser gives up", async () => {
    const release = vi.fn();
    await downloadBody(big(), release).cancel();
    expect(release).toHaveBeenCalled();
  });

  it("is freed, and the download ended, when nobody finishes reading", async () => {
    vi.useFakeTimers();
    const release = vi.fn();
    const reader = downloadBody(big(), release, 1000).getReader();
    await vi.advanceTimersByTimeAsync(1001);
    expect(release).toHaveBeenCalled();
    await expect(reader.read()).rejects.toThrow("too long");
  });

  it("serves an empty file and frees its slot", async () => {
    const release = vi.fn();
    expect(await new Response(downloadBody(Buffer.alloc(0), release)).arrayBuffer()).toHaveProperty("byteLength", 0);
    expect(release).toHaveBeenCalled();
  });
});
