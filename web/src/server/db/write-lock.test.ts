import { createClient } from "@libsql/client";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withLockRetry, type Db } from "@/server/db";
import { isLockError } from "@/server/db/errors";
import { isWriteStatement, WriteQueue } from "@/server/db/write-lock";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let db: Db;

beforeEach(async () => {
  ctx = await useFreshDb();
  db = ctx.db;
  await db.run(sql`create table lock_probe (v text not null unique)`);
});
afterEach(async () => {
  await ctx.cleanup();
});

/** A second client on the same file: what the worker process looks like to the web process. */
function otherProcess() {
  return createClient({ url: process.env.DATABASE_URL as string });
}

const nextTimer = () => new Promise((resolve) => setTimeout(resolve, 0));

async function values(client: ReturnType<typeof otherProcess>) {
  return (await client.execute("select v from lock_probe order by v")).rows.map((row) => row.v);
}

describe("writers in one process", () => {
  // The first transaction stays open across real timers. If the second writer reached SQLite
  // meanwhile, its busy wait would stop those timers and it would fail with SQLITE_BUSY.
  it.each([
    ["transaction", () => db.transaction(async (tx) => { await tx.run(sql`insert into lock_probe values ('second')`); })],
    ["plain write", async () => { await db.run(sql`insert into lock_probe values ('second')`); }],
  ])("a %s waits for the open transaction without an error", async (_name, second) => {
    const order: string[] = [];
    const first = db.transaction(async (tx) => {
      await tx.run(sql`insert into lock_probe values ('first')`);
      for (let i = 0; i < 5; i++) await nextTimer();
      order.push("first");
    });
    const waiting = second().then(() => order.push("second"));
    await Promise.all([first, waiting]);
    expect(order).toEqual(["first", "second"]);
  });

  it("reads do not wait for an open transaction", async () => {
    await db.transaction(async (tx) => {
      await tx.run(sql`insert into lock_probe values ('open')`);
      expect(await db.all(sql`select v from lock_probe`)).toEqual([]);
    });
  });

  it("a failed transaction lets the next writer in", async () => {
    await expect(db.transaction(async () => { throw new Error("nope"); })).rejects.toThrow("nope");
    await db.run(sql`insert into lock_probe values ('after')`);
    await expect(db.run(sql`insert into lock_probe values ('after')`)).rejects.toThrow();
    await db.run(sql`insert into lock_probe values ('later')`);
    expect(await db.all(sql`select v from lock_probe`)).toHaveLength(2);
  });

  it("a write that would wait for its own transaction fails at once", async () => {
    const nested = db.transaction(async () => { await db.run(sql`insert into lock_probe values ('nested')`); });
    await expect(nested).rejects.toMatchObject({ cause: { message: expect.stringMatching(/write through its handle/) } });
    await db.run(sql`insert into lock_probe values ('after')`);
  });
});

describe("a lock held by another process", () => {
  /** Meets SQLITE_BUSY on every pooled connection, as only a cached one would show the damage. */
  async function meetBusy(write: () => Promise<unknown>) {
    const client = (globalThis as unknown as { __eggDb: { client: ReturnType<typeof otherProcess> } }).__eggDb.client;
    // Do not sit through the real five seconds; the pool hands out every connection for this.
    await Promise.all(Array.from({ length: 20 }, () => client.execute("PRAGMA busy_timeout = 1")));
    const other = otherProcess();
    const lock = await other.transaction("write");
    try {
      const error = await write().then(() => null, (err: unknown) => err);
      expect(error).not.toBeNull();
    } finally {
      await lock.rollback();
    }
    return other;
  }

  it.each([
    ["transaction", () => db.transaction(async () => undefined)],
    ["plain write", () => db.run(sql`insert into lock_probe values ('refused')`)],
  ])("a %s refused with SQLITE_BUSY leaves its connection usable", async (_name, write) => {
    const other = await meetBusy(write);
    try {
      // The connection that was refused is the next one the pool hands out. It used to keep the
      // failed statement open: this transaction could not commit, and the plain insert reported
      // success without ever being committed.
      await db.transaction(async (tx) => { await tx.run(sql`insert into lock_probe values ('a')`); });
      await db.run(sql`insert into lock_probe values ('b')`);
      expect(await values(other)).toEqual(["a", "b"]);
      await other.execute("insert into lock_probe values ('c')");
    } finally {
      other.close();
    }
  });

  it("withLockRetry retries a plain write whose lock error drizzle wrapped", async () => {
    const run = vi.fn(async () => { await db.run(sql`insert into lock_probe values ('kept')`); });
    const other = await meetBusy(run);
    try {
      const lock = await other.transaction("write");
      setTimeout(() => void lock.rollback(), 30);
      await withLockRetry(run);
      expect(run.mock.calls.length).toBeGreaterThan(2);
      expect(await values(other)).toEqual(["kept"]);
    } finally {
      other.close();
    }
  });
});

it("tells writes from reads", () => {
  for (const text of ["insert into a values (1)", "  UPDATE a SET b = 1", "with x as (select 1) delete from a", "create table a (b)"]) {
    expect(isWriteStatement(text), text).toBe(true);
  }
  for (const text of ["select 1", "PRAGMA page_count", "with x as (select 1) select * from x", "VACUUM INTO 'a'"]) {
    expect(isWriteStatement(text), text).toBe(false);
  }
});

it("finds a lock error that drizzle wrapped, and only a lock error", () => {
  const driver = Object.assign(new Error("SQLITE_BUSY: database is locked"), { code: "SQLITE_BUSY" });
  expect(isLockError(driver)).toBe(true);
  expect(isLockError(Object.assign(new Error("Failed query: insert into a values (1)"), { cause: driver }))).toBe(true);
  expect(isLockError(Object.assign(new Error("x"), { code: "SQLITE_LOCKED_SHAREDCACHE" }))).toBe(true);
  expect(isLockError(Object.assign(new Error("x"), { cause: Object.assign(new Error("y"), { code: "SQLITE_CONSTRAINT_UNIQUE" }) }))).toBe(false);
  expect(isLockError(new Error("SQLITE_BUSY mentioned in text only"))).toBe(false);
  expect(isLockError(undefined)).toBe(false);
});

describe("the write queue cannot deadlock itself", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const nestedError = /write through its handle/;

  it("refuses a write started from inside a turn, however the code got there", async () => {
    const queue = new WriteQueue();
    await expect(queue.run(async () => queue.run(async () => 1))).rejects.toThrow(nestedError);
    // Parallel branches, timers and promise callbacks all inherit the turn.
    await expect(queue.run(async () => Promise.all([queue.run(async () => 1), queue.run(async () => 2)]))).rejects.toThrow(nestedError);
    await expect(queue.run(() => sleep(1).then(() => queue.run(async () => 1)))).rejects.toThrow(nestedError);
    // Each refusal released its turn.
    await expect(queue.run(async () => "free")).resolves.toBe("free");
  });

  it("lets a write that outlives its turn queue like any other", async () => {
    const queue = new WriteQueue();
    let late: Promise<string> | undefined;
    await queue.run(async () => {
      late = sleep(5).then(() => queue.run(async () => "late"));
      late.catch(() => undefined);
    });
    await expect(late).resolves.toBe("late");
  });

  it("runs waiting writers one at a time in arrival order, and carries on after a failure", async () => {
    const queue = new WriteQueue();
    const events: string[] = [];
    const write = (name: string, fail = false) => queue.run(async () => {
      events.push(`${name}:start`);
      await sleep(2);
      events.push(`${name}:end`);
      if (fail) throw new Error(name);
    });
    const results = await Promise.allSettled([write("a"), write("b", true), write("c")]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(events).toEqual(["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
  });

  it("gives up on a holder that never finishes, with an error a retry loop will not repeat", async () => {
    const queue = new WriteQueue(20);
    void queue.run(() => new Promise(() => undefined));
    const error = await queue.run(async () => 1).then(() => null, (err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(isLockError(error)).toBe(false);
  });
});
