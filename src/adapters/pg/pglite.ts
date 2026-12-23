/**
 * PGlite adapter (`okmodel/pg/pglite`).
 *
 * One database is a pool of one. `cancel` is false: a statement already
 * running cannot be aborted. `@electric-sql/pglite` is a peer of this entry.
 */

import { stampSearchPath } from "./search-path.js";
import type { PGlite, QueryOptions } from "@electric-sql/pglite";

import type {
  DescribeResult,
  DriverConnection,
  DriverPool,
  DriverPoolConfig,
  DriverStats,
  ExecuteResult,
  Notice,
  WireValue,
} from "../../contracts/driver.js";
import { markPushDriver, PGLITE_CAPABILITIES } from "../capabilities.js";
import { driverErrors, rejectCancelled, rejectClosed, rejectTimedOut } from "../failure.js";
import type { BatchSession } from "./batch.js";
import { nextTransactionDepth, runCall, type Watch } from "./call.js";
import { noTimeout } from "./no-inflight-timeout.js";
import type { TemplateTicket } from "./pglite-template.js";
import { EMPTY_NOTICES, resultFrom } from "./result.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let pgliteTemplateModule: Promise<typeof import("./pglite-template.js")> | undefined;
let batchModule: Promise<typeof import("./batch.js")> | undefined;
let reservedModule: Promise<typeof import("./reserved.js")> | undefined;
let pgliteWireModule: Promise<typeof import("./pglite-wire.js")> | undefined;
let pgliteBootModule: Promise<typeof import("./pglite-boot.js")> | undefined;

export { PGLITE_CAPABILITIES as capabilities } from "../capabilities.js";

/** Options for {@link open}. The pool size is always one. */
export type PgliteConfig = DriverPoolConfig & {
  /** Data directory. `memory://` when omitted. */
  readonly dataDir?: string;
  /** Session search path. PGlite has one session, so it is set once when the database starts. */
  readonly searchPath?: string;
};

/**
 * Opens a PGlite pool of one.
 *
 * @param config - Data directory and acquire timeout. `max` is ignored
 * @returns The pool
 */
export async function open(config: PgliteConfig = {}): Promise<DriverPool> {
  const acquireMs = config.timeouts?.acquire;
  const slot = new Slot();
  const notices = noticeBuffer();
  let closed = false;
  let inflight = 0;
  let starting: Promise<Started> | undefined;
  let extensionNames: readonly string[] = [];
  let template: TemplateTicket | undefined;

  function prepareExtensions(names: readonly string[]): Promise<void> {
    if (starting !== undefined) return Promise.resolve();
    extensionNames = names;
    return Promise.resolve();
  }

  /**
   * Claims the prepared template for `key` before the database starts.
   *
   * Only a pool that has not started and keeps its data in memory takes part. The ticket's
   * `dump` is set when a dump is kept for `key`, and this pool then starts from it. The first
   * claim of a key keeps nothing. The second publishes the dump, and the store keeps at most
   * three.
   */
  async function prepareTemplate(key: string): Promise<TemplateTicket | undefined> {
    if (starting !== undefined || (config.dataDir ?? "memory://") !== "memory://") return undefined;
    const claim = await (
      await (pgliteTemplateModule ??= import("./pglite-template.js"))
    ).claimTemplate(key);
    template = {
      dump: claim.dump,
      publish: async () => claim.publish((await boot()).db),
      abandon: claim.abandon,
    };
    return template;
  }

  function boot(): Promise<Started> {
    starting ??= (pgliteBootModule ??= import("./pglite-boot.js")).then(async (boot) => {
      const opened = await boot.openPglite(
        config.dataDir ?? "memory://",
        notices.push,
        await boot.loadContrib(extensionNames),
        config.searchPath,
        template?.dump,
        config.driver,
      );
      return {
        db: opened.db,
        session: new PgliteSession(
          opened.db,
          opened.options,
          notices,
          () => {
            inflight += 1;
          },
          () => {
            inflight = Math.max(0, inflight - 1);
          },
          opened.fail,
        ),
      };
    });
    return starting;
  }

  async function lease(): Promise<DriverConnection> {
    if (closed) return rejectClosed();
    await slot.acquire(acquireMs);
    let started: Started;
    try {
      started = await boot();
    } catch (error) {
      slot.release();
      throw error;
    }
    const { session } = started;
    let released = false;
    return {
      execute: (text, params, options) => {
        const refused = noTimeout(options);
        if (refused !== undefined) return refused;
        return runCall(closed, options, (watch) => session.query(text, params, watch));
      },
      batch: (statements, options) => {
        const refused = noTimeout(options);
        if (refused !== undefined) return refused;
        return runCall(closed, options, async (watch) => {
          const { runAtomicBatch } = await (batchModule ??= import("./batch.js"));
          return runAtomicBatch(session, statements, watch);
        });
      },
      async release() {
        if (released) return;
        released = true;
        try {
          const { resetQueried } = await (reservedModule ??= import("./reserved.js"));
          await resetQueried(session, config.searchPath);
        } finally {
          slot.release();
        }
      },
    };
  }

  const pool: DriverPool = {
    capabilities: PGLITE_CAPABILITIES,
    execute(text, params, options) {
      const refused = noTimeout(options);
      if (refused !== undefined) return refused;
      return runCall(closed, options, async (watch) => {
        await slot.acquire(acquireMs);
        try {
          return await (await boot()).session.query(text, params, watch);
        } finally {
          slot.release();
        }
      });
    },
    async batch(statements, options) {
      const refused = noTimeout(options);
      if (refused !== undefined) return refused;
      const connection = await lease();
      try {
        return await connection.batch(statements, options);
      } finally {
        await connection.release();
      }
    },
    reserve: () => lease(),
    // In-process: no connection to lose, so a COMMIT is never left unanswered and this is never asked.
    outcome: () => Promise.resolve("unknown"),
    async describe(text): Promise<DescribeResult> {
      await slot.acquire(acquireMs);
      try {
        const { describeOnPglite } = await (pgliteWireModule ??= import("./pglite-wire.js"));
        return await describeOnPglite((await boot()).db, text);
      } finally {
        slot.release();
      }
    },
    async listen(channel, onNotify) {
      // PGlite builds `LISTEN <name>` from its argument as written and folds an
      // unquoted name to lower case, so a colon or a capital in a channel broke
      // it. This quotes the name and matches the exact one the server sends.
      const quoted = quoteIdent(channel);
      const { db } = await boot();
      const off = db.onNotification((name, payload) => {
        if (name === channel) onNotify(payload);
      });
      try {
        await db.exec(`LISTEN ${quoted}`);
      } catch (error) {
        off();
        throw error;
      }
      return async () => {
        off();
        await db.exec(`UNLISTEN ${quoted}`);
      };
    },
    stats(): DriverStats {
      return { size: 1, idle: slot.idle, inflight, waiting: slot.waiting };
    },
    async close() {
      closed = true;
      template?.abandon();
      if (starting === undefined) return;
      await (await starting).db.close();
    },
  };
  markPushDriver(pool, 3);
  Object.defineProperty(pool, Symbol.for("okm.driver.entry"), { value: "pglite" });
  return stampSearchPath(
    Object.assign(pool, { prepareExtensions, prepareTemplate }),
    config.searchPath,
  );
}

type Started = { readonly db: PGlite; readonly session: PgliteSession };

/**
 * A pool whose `close` marks this client only.
 *
 * The inner pool stays open. A later call fails as unavailable.
 *
 * @param pool - The caller's pool
 * @returns A pool the client owns
 */
export function seal(pool: DriverPool): DriverPool {
  let closed = 0;
  return new Proxy(pool, {
    get: (inner, key) =>
      key === "close"
        ? () => Promise.resolve((closed = 1))
        : ((inner = (inner as never)[key]),
          closed && (inner as { call?: unknown })?.call ? () => rejectClosed() : inner),
  });
}

class PgliteSession implements BatchSession {
  readonly canCancel = false;
  private transactionDepth = 0;
  private readonly db: PGlite;
  private readonly options: QueryOptions;
  private readonly notices: NoticeBuffer;
  private readonly enter: () => void;
  private readonly leave: () => void;
  private readonly fail: (error: unknown) => Promise<unknown>;

  /**
   * @param db - The database
   * @param options - Reused query options. Not allocated per call
   * @param notices - Notices for the statement in flight
   * @param enter - Marks one statement in flight
   * @param leave - Marks that statement finished
   * @param fail - Maps a driver exception. Loaded with the wire codecs
   */
  constructor(
    db: PGlite,
    options: QueryOptions,
    notices: NoticeBuffer,
    enter: () => void,
    leave: () => void,
    fail: (error: unknown) => Promise<unknown>,
  ) {
    this.db = db;
    this.options = options;
    this.notices = notices;
    this.enter = enter;
    this.leave = leave;
    this.fail = fail;
  }

  /** @inheritdoc */
  query(
    text: string,
    params: readonly WireValue[] | undefined,
    watch: Watch | undefined,
  ): Promise<ExecuteResult> {
    const why = watch?.reason();
    if (why === "timeout") return rejectTimedOut();
    if (why === "cancelled" || watch?.signal.aborted === true) return rejectCancelled();
    this.enter();
    const pending =
      params === undefined || params.length === 0
        ? this.db.query(text, undefined, this.options)
        : this.db.query(text, params as unknown as never[], this.options);
    return pending.then(
      (result) => {
        this.leave();
        this.note(text);
        return resultFrom(result, this.notices.take());
      },
      (error: unknown) => {
        this.leave();
        this.notices.take();
        return this.fail(stampQuery(error, text)).then((mapped) => {
          throw mapped;
        });
      },
    );
  }

  /** @inheritdoc */
  inTransaction(): boolean {
    return this.transactionDepth > 0;
  }

  /** @inheritdoc */
  abandon(): void {
    this.transactionDepth = 0;
  }

  /** Rolls back after a failed reserved session. Depth is cleared either way. */
  rollback(): Promise<void> {
    return this.query("ROLLBACK", undefined, undefined).then(
      () => {
        this.transactionDepth = 0;
      },
      (error: unknown) => {
        this.transactionDepth = 0;
        throw error;
      },
    );
  }

  private note(text: string): void {
    this.transactionDepth = nextTransactionDepth(this.transactionDepth, text);
  }
}

type NoticeBuffer = {
  push: (notice: {
    severity?: string | undefined;
    code?: string | undefined;
    message?: string | undefined;
  }) => void;
  take(): readonly Notice[];
};

function noticeBuffer(): NoticeBuffer {
  let notices: Notice[] | undefined;
  return {
    push: (notice) => {
      const severity = notice.severity ?? "";
      const message = notice.message ?? "";
      const code = notice.code !== undefined && notice.code.length > 0 ? notice.code : undefined;
      const entry: Notice =
        code === undefined ? { severity, message } : { severity, message, code };
      (notices ??= []).push(entry);
    },
    take() {
      const taken = notices ?? EMPTY_NOTICES;
      notices = undefined;
      return taken;
    },
  };
}

class Slot {
  private held = false;
  private readonly waiters: {
    resolve: () => void;
    timer: ReturnType<typeof setTimeout> | undefined;
  }[] = [];

  /**
   * Takes the single connection, or waits.
   *
   * @param acquireMs - Deadline. Omitted waits without one
   */
  acquire(acquireMs: number | undefined): Promise<void> {
    if (!this.held) {
      this.held = true;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        timer: undefined as ReturnType<typeof setTimeout> | undefined,
      };
      if (acquireMs !== undefined) {
        waiter.timer = setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index !== -1) this.waiters.splice(index, 1);
          void driverErrors().then((errors) => {
            reject(errors.acquireTimeout());
          });
        }, acquireMs);
      }
      this.waiters.push(waiter);
    });
  }

  /** Hands the connection to the next waiter, or marks it idle. */
  release(): void {
    const next = this.waiters.shift();
    if (next === undefined) {
      this.held = false;
      return;
    }
    if (next.timer !== undefined) clearTimeout(next.timer);
    next.resolve();
  }

  /** One when the connection is not checked out. */
  get idle(): number {
    return this.held ? 0 : 1;
  }

  /** Callers waiting for the connection. */
  get waiting(): number {
    return this.waiters.length;
  }
}

function stampQuery(error: unknown, text: string): unknown {
  if (typeof error === "object" && error !== null && !("query" in error))
    Reflect.set(error, "query", text);
  return error;
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}
