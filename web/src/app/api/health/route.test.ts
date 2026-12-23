import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFreshDb } from "@/server/test/db";

const mocks = vi.hoisted(() => ({ getDb: vi.fn() }));

vi.mock("@/server/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/db")>();
  mocks.getDb.mockImplementation(actual.getDb);
  return { ...actual, getDb: mocks.getDb };
});

import { GET } from "./route";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let fakeNow = Date.UTC(2026, 0, 1);

beforeEach(async () => {
  ctx = await useFreshDb();
  fakeNow += 10_000;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(fakeNow);
  mocks.getDb.mockClear();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await ctx.cleanup();
});

describe("GET /api/health", () => {
  it("returns only the healthy status with no-store and no cookie after querying the database", async () => {
    const get = vi.spyOn(ctx.db, "get");

    const res = await GET();

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"status":"ok"}');
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("returns a generic unavailable response when the database cannot be reached", async () => {
    mocks.getDb.mockRejectedValueOnce(new Error("private database details"));

    const res = await GET();

    expect(res.status).toBe(503);
    expect(await res.text()).toBe('{"status":"unavailable"}');
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("reuses the result for two seconds, then checks the database again", async () => {
    const get = vi.spyOn(ctx.db, "get");

    expect((await Promise.all(Array.from({ length: 5 }, () => GET()))).every((res) => res.status === 200)).toBe(true);
    vi.advanceTimersByTime(1_999);
    expect((await GET()).status).toBe(200);
    expect(get).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    expect((await GET()).status).toBe(200);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("also caches an unavailable result without exposing the error", async () => {
    mocks.getDb.mockRejectedValueOnce(new Error("private database details"));

    const first = await GET();
    const second = await GET();

    expect(first.status).toBe(503);
    expect(second.status).toBe(503);
    expect(await second.text()).toBe('{"status":"unavailable"}');
    expect(mocks.getDb).toHaveBeenCalledTimes(1);
  });
});
