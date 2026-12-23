/**
 * Keyset batches for `.stream()` (spec §10).
 *
 * Loaded the first time `.stream()` is iterated. A find that is only awaited
 * does not load it. Each batch is one finished `page` query: fetch, yield,
 * then fetch the next. A `break` does not hold a connection. A server cursor
 * is not used, so the driver `stream` flag is not read.
 *
 * A stream with `computed` reads every batch in one `REPEATABLE READ`
 * snapshot on a reserved connection, so a count cannot move between batches.
 * The connection is held until the stream ends or the caller breaks.
 */

import { OkmError } from "../contracts/error.js";
import { closedKeys, readTimeout, refuseOption, refuseValue } from "../contracts/option.js";
import { attachHttp, decodeRows, readHandle, type Mods, type Session } from "./client.js";
import { build as pageOf } from "./page.js";
import {
  absentTable,
  fail,
  indexes,
  isRecord,
  readLimit,
  readOptionNames,
  type ArchiveView,
  type ReadCall,
} from "./plan.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let transactionModule: Promise<typeof import("./transaction.js")> | undefined;

/** Rows in one query when the caller does not pass `size`. */
const DEFAULT_BATCH = 1000;

/** Largest `limit` Postgres accepts as a 32-bit integer. */
const MAX_BATCH = 2_147_483_647;

/**
 * Yields decoded rows, one keyset batch at a time.
 *
 * @param session - Connected pool and HTTP statuses
 * @param call - The find being streamed
 * @param mods - `.all` reason and presets
 * @param view - Archive visibility
 * @param batchOptions - `{ batch }`, or omitted for {@link DEFAULT_BATCH}
 * @param log - Attaches the session logger and returns the error
 * @returns One row at a time
 */
export async function* streamRows(
  session: Session,
  call: ReadCall,
  mods: Mods,
  view: ArchiveView | undefined,
  batchOptions: object | undefined,
  log: (error: OkmError) => OkmError,
): AsyncIterable<unknown> {
  const stop = (error: OkmError): never => {
    throw log(attachHttp(session.http, error));
  };
  let batch: number;
  let total: number | undefined;
  let signal: AbortSignal | undefined;
  let deadline: number | undefined;
  try {
    if (call.op !== "find") {
      fail(
        "OKM1120",
        `stream() reads rows from find(). ${call.op}() returns one value.`,
        "Call stream() on a find() call, such as db.users.find({ where }).stream().",
      );
    }
    if (call.search !== undefined) {
      refuseOption(
        "stream()",
        "search",
        readOptionNames("find").filter((name) => name !== "search"),
        "Use find({ search, limit }) for one ranked list.",
      );
    }
    if (Array.isArray(call.select) && call.select.some((item) => typeof item !== "string")) {
      fail(
        "OKM1120",
        "stream() does not take a window. The keyset cursor has no window value to encode.",
        "Leave rowNumber, rank, denseRank, and runningTotal out of select, or read with find().",
      );
    }
    const indexed = indexes(session.schema).get(call.table);
    if (indexed === undefined) absentTable(session.schema, call.table);
    if (indexed.model.primary.length === 0) {
      fail(
        "OKM1120",
        `stream() needs a primary key on ${indexed.model.name}. A keyset batch orders by that key.`,
        "Give the table a primary key. stream() orders by it.",
      );
    }
    batch = readBatch(batchOptions);
    if (mods.all !== undefined && mods.all.length === 0) {
      fail("OKM1101", "find() .all needs a reason.");
    }
    if (call.limit !== undefined) total = readLimit(call.limit, "stream()");
    else if (mods.all === undefined) {
      // The same default `find()` takes (`connect({ limits: { find } })`).
      const fallback = session.l?.find;
      if (fallback === undefined) fail("OKM1101", "find() needs a limit.");
      total = fallback;
    }
    const timeout = readTimeout(call.timeout, "stream()");
    if (timeout !== undefined && !(timeout > 0)) {
      refuseValue(
        "stream()",
        "the option `timeout`",
        call.timeout,
        'Pass timeout: "30s", or a number of milliseconds above 0.',
      );
    }
    signal = signalOf(call.signal);
    deadline = timeout === undefined ? undefined : Date.now() + timeout;
  } catch (error) {
    if (error instanceof OkmError) stop(error);
    throw error;
  }
  if (total === 0) return;

  const cancel = session.pool.capabilities.cancel === true;
  const statement = session.timeouts?.statement;
  // One object for every batch. The router writes the first endpoint into it.
  const pin: { name?: string } = {};
  const byValue = call.computed !== undefined && namesComputed(call);
  let after: string | undefined;
  // The caller's offset is the first row this stream may yield. A computed
  // order passes it to each query. A keyset batch has no offset clause, so
  // `skip` drops that many rows before the first yield.
  const callerOffset = call.offset === undefined ? 0 : readLimit(call.offset, "stream()", "offset");
  let offset = callerOffset;
  let skip = callerOffset;
  let left = total;
  let pending: Promise<unknown> | undefined;
  const sizeOf = (): number => (left === undefined ? batch : Math.min(batch, left));
  const read = async (at: Session, size: number): Promise<Batch> => {
    if (signal?.aborted === true) {
      stop(new OkmError("cancelled", "The stream was cancelled.", { kind: "cancelled" }));
    }
    const timeout = batchTimeout(timeLeft(deadline), cancel, statement);
    if (byValue) {
      const rows = (await readHandle(
        at,
        call.table,
        {
          ...call,
          limit: size,
          offset,
          ...(signal === undefined ? {} : { signal }),
          ...(timeout === undefined ? {} : { timeout }),
        },
        mods,
        (plan, wire) => decodeRows(plan, wire, call.table),
      )) as readonly unknown[];
      offset += rows.length;
      return { rows, more: rows.length === size };
    }
    const handle = pageOf(
      at,
      call.table,
      pageFields(call, size, after, signal, timeout),
      mods,
      view,
      pin,
    );
    pending = handle;
    const value = asPage(await handle);
    pending = undefined;
    after = value.next ?? undefined;
    return { rows: value.items, more: value.next !== null && value.items.length >= size };
  };
  try {
    if (call.computed !== undefined && session.tx === undefined) {
      if (
        session.pool.reserve === undefined ||
        session.pool.capabilities.transactions !== "interactive"
      ) {
        stop(
          new OkmError(
            "OKM1111",
            `stream() with computed reads one snapshot, which needs a driver with transactions: "interactive". This driver has "${session.pool.capabilities.transactions}".`,
            {
              fix: {
                summary:
                  "Read with find and computed, or use a driver with interactive transactions.",
              },
            },
          ),
        );
      }
      const { snapshot } = await (transactionModule ??= import("./transaction.js"));
      yield* snapshotRows(session, snapshot, read, sizeOf, (rows) => {
        left = left === undefined ? undefined : left - rows;
        return left === undefined || left > 0;
      });
      return;
    }
    while (left === undefined || left > 0) {
      const size = sizeOf();
      const { rows, more } = await read(session, size);
      let index = 0;
      if (skip > 0 && !byValue) {
        if (skip >= rows.length) {
          skip -= rows.length;
          if (!more) return;
          continue;
        }
        index = skip;
        skip = 0;
      }
      for (; index < rows.length; index += 1) {
        const row = rows[index];
        yield row;
        if (left !== undefined) {
          left -= 1;
          if (left === 0) return;
        }
      }
      if (!more) return;
    }
  } catch (error) {
    if (
      error instanceof OkmError &&
      error.kind === "timeout" &&
      error.message === "The stream timed out."
    ) {
      stop(error);
    }
    throw error;
  } finally {
    if (pending !== undefined) {
      void pending.then(
        () => undefined,
        () => undefined,
      );
    }
  }
}

/** One fetched batch, and whether another may follow. */
type Batch = { readonly rows: readonly unknown[]; readonly more: boolean };

/** `true` when `orderBy` names a computed value, which a keyset cursor cannot hold. */
function namesComputed(call: ReadCall): boolean {
  const { computed, orderBy } = call;
  if (!isRecord(computed) || !isRecord(orderBy)) return false;
  return Object.keys(orderBy).some((key) => Object.hasOwn(computed, key));
}

/** A one-shot signal between the snapshot and the iterator. */
function mailbox<T>(): { readonly promise: Promise<T>; readonly send: (value: T) => void } {
  let send: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    send = resolve;
  });
  return { promise, send };
}

/**
 * Reads the batches inside one snapshot and hands each to the iterator.
 *
 * The snapshot runs beside the iterator. It reads a batch, passes it over, and
 * waits until the iterator has yielded every row and asks for the next. A
 * `break` tells it to stop, and the connection goes back to the pool.
 *
 * @param session - Session whose pool reserves the connection
 * @param snapshot - Runs a function in the snapshot
 * @param read - Reads one batch on the held session
 * @param sizeOf - Rows the next batch asks for
 * @param took - Records the rows a batch gave. Returns false when the stream total is reached
 * @returns One row at a time
 */
async function* snapshotRows(
  session: Session,
  snapshot: typeof import("./transaction.js").snapshot,
  read: (at: Session, size: number) => Promise<Batch>,
  sizeOf: () => number,
  took: (rows: number) => boolean,
): AsyncIterable<unknown> {
  type Mail = { readonly batch: Batch } | { readonly error: unknown };
  const chan = { toIterator: mailbox<Mail>(), toSnapshot: mailbox<boolean>() };
  const running = snapshot(session, async (held) => {
    for (;;) {
      const size = sizeOf();
      const got = await read(held, size);
      const rows = got.rows.slice(0, size);
      const more = got.more && took(rows.length);
      const proceed = chan.toSnapshot;
      chan.toIterator.send({ batch: { rows, more } });
      if (!more || !(await proceed.promise)) return;
    }
  });
  running.catch((error: unknown) => chan.toIterator.send({ error }));
  let finished = false;
  try {
    for (;;) {
      const mail = await chan.toIterator.promise;
      if ("error" in mail) throw mail.error;
      yield* mail.batch.rows;
      if (!mail.batch.more) break;
      const proceed = chan.toSnapshot;
      chan.toIterator = mailbox();
      chan.toSnapshot = mailbox();
      proceed.send(true);
    }
    finished = true;
  } finally {
    chan.toSnapshot.send(false);
    if (finished) await running;
    else await running.catch(() => undefined);
  }
}

/**
 * Reads `{ size }` and refuses any other key. `batch` is refused with `size`.
 *
 * @param options - Caller options, or omitted
 * @returns The batch size
 */
function readBatch(options: object | undefined): number {
  if (options === undefined) return DEFAULT_BATCH;
  if (!isRecord(options)) {
    refuseValue(
      "stream()",
      "its options",
      options,
      "Pass { size: 500 }, or leave the options out.",
    );
  }
  closedKeys("stream()", options, ["size"], undefined, { batch: "size" });
  const batch = options.size;
  if (batch === undefined) return DEFAULT_BATCH;
  if (typeof batch !== "number" || !Number.isInteger(batch) || batch < 1 || batch > MAX_BATCH) {
    refuseValue(
      "stream()",
      "the option `size`",
      batch,
      "Pass size: 500, a whole number from 1 to 2147483647.",
    );
  }
  return batch;
}

/**
 * Page options for one batch. The find's `limit` is the stream total, not this size.
 *
 * @param call - The find
 * @param size - Rows this batch asks for
 * @param after - Cursor from the previous batch
 * @param signal - Aborts this batch
 * @param timeout - Milliseconds left for this batch, on a driver that can cancel
 * @returns Options `page` accepts
 */
function pageFields(
  call: ReadCall,
  size: number,
  after: string | undefined,
  signal: AbortSignal | undefined,
  timeout: number | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = { limit: size };
  if (call.where !== undefined) out.where = call.where;
  if (call.select !== undefined) out.select = call.select;
  if (call.orderBy !== undefined) out.orderBy = call.orderBy;
  if (call.include !== undefined) out.include = call.include;
  if (call.computed !== undefined) out.computed = call.computed;
  if (call.route !== undefined) out.route = call.route;
  if (after !== undefined) out.after = after;
  if (signal !== undefined) out.signal = signal;
  if (timeout !== undefined) out.timeout = timeout;
  return out;
}

/**
 * Milliseconds still left in the stream budget.
 *
 * @param deadline - Absolute time the stream must stop, when `timeout` was set
 * @returns Time left, or `undefined` when the stream has no budget
 */
function timeLeft(deadline: number | undefined): number | undefined {
  if (deadline === undefined) return undefined;
  const left = deadline - Date.now();
  if (left <= 0) throw new OkmError("timeout", "The stream timed out.", { kind: "timeout" });
  return left;
}

/**
 * Timeout passed to one batch.
 *
 * A driver that cannot cancel refuses a positive timeout, so the budget is
 * checked before the batch instead. A driver that can cancel gets the time
 * still left, and a shorter session statement timeout when one is set.
 *
 * @param remaining - Time left in the stream budget
 * @param cancel - Driver `cancel` flag
 * @param statement - Session statement timeout
 * @returns The timeout for this query, or `undefined` to leave the session default
 */
function batchTimeout(
  remaining: number | undefined,
  cancel: boolean,
  statement: number | undefined,
): number | undefined {
  if (!cancel || remaining === undefined) return undefined;
  if (statement !== undefined && statement > 0 && statement < remaining) return statement;
  return remaining;
}

/**
 * Reads an AbortSignal off the find.
 *
 * @param value - The caller's `signal`
 * @returns The signal, when it has `aborted`
 */
function signalOf(value: unknown): AbortSignal | undefined {
  if (typeof value === "object" && value !== null && "aborted" in value) {
    return value as AbortSignal;
  }
  return undefined;
}

/**
 * Reads `{ items, next }` from one page.
 *
 * @param value - What `page` resolved to
 * @returns The rows and the cursor
 */
function asPage(value: unknown): {
  readonly items: readonly unknown[];
  readonly next: string | null;
} {
  if (typeof value !== "object" || value === null || !("items" in value) || !("next" in value)) {
    throw new OkmError("OKM1120", "stream() did not get a page of rows.", {
      fix: { summary: "Report this as a bug: page() returns { items, next } for every batch." },
    });
  }
  const items = value.items;
  const next = value.next;
  if (!Array.isArray(items) || (next !== null && typeof next !== "string")) {
    throw new OkmError("OKM1120", "stream() did not get a page of rows.", {
      fix: { summary: "Report this as a bug: page() returns { items, next } for every batch." },
    });
  }
  return { items, next };
}
