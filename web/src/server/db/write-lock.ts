import { AsyncLocalStorage } from "node:async_hooks";
import type { Client, InStatement, Transaction, TransactionMode } from "@libsql/client";
import type { LibSQLDatabase } from "drizzle-orm/libsql";

/*
 * The local libsql client runs every statement synchronously. Two things follow, and both broke
 * concurrent writes:
 *
 * 1. A writer that waits out busy_timeout blocks the event loop. When the lock belongs to another
 *    transaction in this process, that transaction cannot finish, so the wait always fails.
 * 2. The driver does not reset a prepared statement that failed with SQLITE_BUSY. Until it is
 *    garbage collected, its pooled connection counts a write in progress: COMMIT is refused with
 *    "SQL statements in progress", and a plain insert reports success but is never committed.
 *
 * So writers in this process queue here before they touch SQLite, and the write lock, which another
 * process can still hold, is taken through `exec`, which finalizes the statement when it fails.
 */

/** Longest wait for a turn. Transactions here take milliseconds; this only ends a wait that cannot. */
const MAX_WAIT_MS = 30_000;

/** One writer at a time, first come first served. */
export class WriteQueue {
  constructor(private readonly maxWaitMs = MAX_WAIT_MS) {}
  #taken = false;
  #waiting: (() => void)[] = [];
  /** Set while a turn's own code runs, so a write that would wait for itself is recognised. */
  #turn = new AsyncLocalStorage<{ active: boolean }>();

  async run<T>(write: () => Promise<T>): Promise<T> {
    if (this.#turn.getStore()?.active) {
      // Not a lock error on purpose: withLockRetry must not retry a mistake that cannot clear.
      throw new Error("A transaction is open here: write through its handle instead of the database.");
    }
    await this.#enter();
    const turn = { active: true };
    try {
      return await this.#turn.run(turn, write);
    } finally {
      turn.active = false;
      const next = this.#waiting.shift();
      if (next) next();
      else this.#taken = false;
    }
  }

  async #enter(): Promise<void> {
    if (!this.#taken) {
      this.#taken = true;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const enter = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.#waiting.splice(this.#waiting.indexOf(enter), 1);
        // Not a lock error: a holder that stays 30s will not be gone after a retry either.
        reject(new Error("Timed out waiting for another write in this process to finish."));
      }, this.maxWaitMs);
      this.#waiting.push(enter);
    });
  }
}

/** Statements that take the write lock. VACUUM INTO only reads, and cannot run in a transaction. */
export function isWriteStatement(text: string): boolean {
  return /^\s*(?:insert|update|delete|replace|create|drop|alter)\b/i.test(text)
    || /^\s*with\b[\s\S]*\b(?:insert\s+into|replace\s+into|delete\s+from|update)\b/i.test(text);
}

/** Make write transactions on this client leave no failed statement behind when the lock is refused. Call first. */
export function cleanWriteLocks(client: Client): void {
  const transaction = client.transaction.bind(client);
  client.transaction = async (mode: TransactionMode = "write"): Promise<Transaction> => {
    if (mode !== "write") return transaction(mode);
    // A deferred BEGIN takes no lock, so it cannot fail; the exec then swaps it for the real one.
    const tx = await transaction("deferred");
    try {
      await tx.executeMultiple("COMMIT; BEGIN IMMEDIATE");
      return tx;
    } catch (err) {
      tx.close();
      throw err;
    }
  };
}

/** Queue every write made through `db`: transactions, and single statements on `client`. */
export function queueWrites<S extends Record<string, unknown>>(client: Client, db: LibSQLDatabase<S>): void {
  const queue = new WriteQueue();

  const execute = client.execute.bind(client) as (stmt: InStatement, args?: unknown) => ReturnType<Client["execute"]>;
  client.execute = ((stmt: InStatement, args?: unknown) => {
    if (!isWriteStatement(typeof stmt === "string" ? stmt : stmt.sql)) return execute(stmt, args);
    return queue.run(async () => {
      const tx = await client.transaction("write");
      try {
        const result = await tx.execute(typeof stmt === "string" && args ? { sql: stmt, args: args as never } : stmt);
        await tx.commit();
        return result;
      } finally {
        tx.close();
      }
    });
  }) as Client["execute"];

  const transaction = db.transaction.bind(db);
  db.transaction = (run, config) => queue.run(() => transaction(run, config));
}
