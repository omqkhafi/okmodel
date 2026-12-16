/**
 * Public `tx()` (spec §15, §15.2).
 *
 * One transaction reserves one connection of the primary. Every statement of
 * the callback, its savepoints, and its batches run on that connection, and it
 * goes back to the pool at commit, rollback, or cancellation. The callback gets
 * a client built on a pool that is a facade over that connection, so reads,
 * writes, includes, presets, tenancy, and archive handling are the ones the
 * caller's client already has. Loaded the first time `tx()` is called.
 */

import { isConnectionLost } from "../contracts/connection.js";
import type {
  DriverConnection,
  DriverPool,
  ExecuteOptions,
  ExecuteResult,
  Statement,
  WireValue,
} from "../contracts/driver.js";
import { OkmError } from "../contracts/error.js";
import {
  closedKeys,
  closedValue,
  readTimeout,
  refuseValue,
  requireDuration,
} from "../contracts/option.js";
import { DriverError } from "../adapters/error.js";
import { bare, gated, openClient, settleCall, withHttp, type Session } from "./client.js";
import { phase, report } from "./hookm.js";
import { refuseUncancellableTimeout } from "./inflight.js";
import { fail, isRecord, rejectKeys, WAIT_FIX } from "./plan.js";
import { outcomeOption } from "./tx-outcome.js";
import type { CallOptions, TxOptions } from "./types.js";

/** The hookm calls a transaction makes. A plain object, so the bundle needs no namespace helper. */
const hookm = { phase, report };

type After = () => void | Promise<void>;

/** Marks the pool of a transaction's connection with the pool under it. Read by the RLS role check. */
const UNDER_TX = Symbol.for("okmodel.tx.under");

/** The key a driver connection carries when it can be closed instead of rolled back and released. */
const DISCARD = Symbol.for("okmodel.connection.discard");

/** The key a driver connection carries when it can commit and clear in one message. */
const COMMIT_RESET = Symbol.for("okmodel.commit.reset");

const BEGIN = {
  "read committed": "BEGIN ISOLATION LEVEL READ COMMITTED",
  "repeatable read": "BEGIN ISOLATION LEVEL REPEATABLE READ",
  serializable: "BEGIN ISOLATION LEVEL SERIALIZABLE",
} as const;

/** The part of `session.tx` this module reads back on a nested call. */
type Held = {
  readonly extras: object;
  readonly depth: number;
  readonly state: Frame;
  readonly gate: Gate;
  readonly after: After[];
};

/**
 * The end marker of one scope: the transaction, or one nested `tx()`.
 *
 * It closes before the scope's own ending statement (`COMMIT`, `ROLLBACK`, `RELEASE SAVEPOINT`,
 * `ROLLBACK TO SAVEPOINT`) is sent, so a statement the callback's branches issue from then on is
 * refused instead of queuing behind that statement on the connection, where it would run on its
 * own. A statement handed out before the close is in the scope, and the scope waits for it.
 */
class Gate {
  closed = false;
  /** The first error of a statement that ended after the gate closed, whoever was waiting for it. */
  lost: { readonly error: unknown } | undefined = undefined;
  private pending = 0;
  private waiting: (() => void)[] = [];

  close(): void {
    this.closed = true;
  }

  /** Throws when the scope has ended. */
  check(): void {
    if (this.closed) {
      throw new OkmError(
        "driver",
        "The transaction has finished. Use the client the callback received only while the callback runs.",
        {
          kind: "driver",
          fix: {
            summary:
              "Read the summary and correct the call. Await every call before the callback returns.",
          },
        },
      );
    }
  }

  /** A statement, or a nested scope, starts. */
  hold(): void {
    this.pending += 1;
  }

  /** What was started has settled. */
  free(): void {
    this.pending -= 1;
    if (this.pending > 0) return;
    const waiting = this.waiting;
    this.waiting = [];
    for (const resume of waiting) resume();
  }

  /** Records a failure of something that ended after the gate closed. */
  fail(error: unknown): void {
    if (this.closed) this.lost ??= { error };
  }

  /** Resolves once nothing handed out by this scope is left running. */
  idle(): Promise<void> {
    if (this.pending === 0) return Promise.resolve();
    return new Promise((resolve) => this.waiting.push(resolve));
  }
}

/**
 * One transaction's connection and the reasons it can no longer run statements.
 *
 * `failed` is the first statement error that left the transaction aborted (or a
 * cancel or timeout, which fail it even when the database could go on). `stopped`
 * is set by the transaction's own deadline, idle limit, or `signal`. `done` is
 * set when the connection has been given back.
 */
class Frame {
  done = false;
  /** The transaction's own scope. A nested `tx()` has a gate of its own. */
  readonly gate = new Gate();
  failed: unknown = undefined;
  stopped: OkmError | undefined = undefined;
  savepoints = 0;
  /** Aborts the statements in flight. Present only when something can stop the transaction. */
  readonly signal: AbortSignal | undefined;
  private readonly abort: AbortController | undefined;
  private active = 0;
  /** Rejects when the transaction is stopped, so a callback that never settles does not hold it. */
  readonly halt: Promise<never>;
  private idle: ReturnType<typeof setTimeout> | undefined = undefined;
  private cut: (error: OkmError) => void = () => undefined;
  readonly conn: DriverConnection;
  private readonly idleMs: number | undefined;

  constructor(conn: DriverConnection, idleMs: number | undefined, stoppable: boolean) {
    this.conn = conn;
    this.idleMs = idleMs;
    this.abort = stoppable ? new AbortController() : undefined;
    this.signal = this.abort?.signal;
    this.halt = new Promise<never>((_, reject) => {
      this.cut = reject;
    });
    this.halt.catch(() => undefined);
  }

  /** Stops the transaction: cancels the statement in flight and fails what runs next. */
  stop(error: OkmError): void {
    if (this.done || this.stopped !== undefined) return;
    this.stopped = error;
    this.abort?.abort();
    this.cut(error);
  }

  /** Throws when the transaction cannot run another statement. */
  check(): void {
    if (!this.done) this.running();
    this.gate.check();
  }

  /** Throws the stop, when the transaction's deadline, idle limit, or signal has stopped it. */
  running(): void {
    if (this.stopped !== undefined) throw this.stopped;
  }

  /** A statement has been handed to the driver and has not settled. */
  busy(): boolean {
    return this.active > 0;
  }

  /** A statement starts. The idle clock stops. */
  enter(): void {
    this.active += 1;
    this.rest();
  }

  /** A statement ends. The idle clock starts when none is left in flight. */
  leave(): void {
    this.active -= 1;
    if (this.active === 0) this.arm();
  }

  /** Starts the idle clock. It runs while no statement is in flight. */
  arm(): void {
    this.rest();
    if (this.idleMs === undefined || this.done || this.active > 0) return;
    this.idle = setTimeout(() => {
      this.stop(
        new OkmError(
          "OKM1849",
          `The transaction sat idle for ${String(this.idleMs)} ms (timeouts.idleInTransaction). No database call ran in that time, so the transaction was rolled back.`,
          {
            kind: "timeout",
            fix: {
              summary:
                "Move awaits that are not database calls out of the tx() callback, or raise timeouts.idleInTransaction.",
            },
          },
        ),
      );
    }, this.idleMs);
  }

  /** Stops the idle clock. */
  rest(): void {
    if (this.idle !== undefined) clearTimeout(this.idle);
    this.idle = undefined;
  }

  /** Records a failed statement. A batch is a savepoint, so only a cancel or a timeout fails the transaction. */
  note(error: unknown, whole: boolean): void {
    const kind = (error as { readonly kind?: unknown } | null)?.kind;
    if (!whole || kind === "cancelled" || kind === "timeout") this.failed ??= error;
  }
}

/**
 * Runs `fn` in a transaction, or in a savepoint when one is already open.
 *
 * @param session - Client session
 * @param args - `[fn]` or `[options, fn]`
 * @returns What `fn` returned
 */
export async function tx(session: Session, args: readonly unknown[]): Promise<unknown> {
  if (typeof args[0] === "function" && args.length > 1) {
    fail(
      "OKM1120",
      "options go first: tx(options, fn).",
      'Write tx({ isolation: "serializable" }, async (tx) => { … }), with the options before the callback.',
    );
  }
  const fn = typeof args[0] === "function" ? args[0] : args[1];
  const given = typeof args[0] === "function" ? {} : (args[0] ?? {});
  try {
    if (typeof fn !== "function") {
      fail(
        "OKM1121",
        "tx expects a callback: tx(fn) or tx(options, fn).",
        "Pass the callback last: tx(async (tx) => { … }).",
      );
    }
    if (!isRecord(given)) {
      fail(
        "OKM1121",
        "tx options must be an object.",
        'Pass { isolation: "serializable" }, or leave the options out.',
      );
    }
    rejectKeys(given, ["isolation", "onLostCommit", "retry", "signal", "timeout"], "tx");
    if (given.signal !== undefined && !(given.signal instanceof AbortSignal)) {
      refuseValue(
        "tx()",
        "the option `signal`",
        given.signal,
        "Pass an AbortSignal, such as AbortSignal.timeout(5000).",
      );
    }
    const timeout = readTimeout(given.timeout, "tx()");
    if (timeout !== undefined && !(timeout > 0)) {
      fail(
        "OKM1120",
        "tx() timeout must be a duration above 0.",
        'Pass timeout: "30s", or leave timeout out for the connect default.',
      );
    }
    const options = { ...given, ...(timeout !== undefined ? { timeout } : {}) } as TxOptions;
    check(options);
    await refuseUncancellableTimeout(session.pool, timeout);
    const call = fn as (t: unknown) => Promise<unknown>;
    return session.tx === undefined
      ? await outer(session, call, options)
      : await nested(session, call, options);
  } catch (error) {
    return failWith(session, error);
  }
}

/**
 * Runs `fn` on one reserved connection in a `REPEATABLE READ` transaction.
 *
 * `stream()` with `computed` reads every batch from the one snapshot. `fn`
 * gets the session whose pool is that connection, not a client.
 *
 * @param session - Client session
 * @param fn - Reads with the held session
 * @returns What `fn` returned
 */
export function snapshot<T>(session: Session, fn: (held: Session) => Promise<T>): Promise<T> {
  return outer(
    session,
    fn as (t: unknown) => Promise<unknown>,
    { isolation: "repeatable read" },
    true,
  ) as Promise<T>;
}

/** Maps a driver error. An error the caller threw, or one already mapped, goes out unchanged. */
function failWith(session: Session, error: unknown): Promise<never> {
  if (error instanceof OkmError || !(error instanceof Error) || error.name !== "DriverError") {
    return Promise.reject(error);
  }
  return settleCall(session, error);
}

function check(options: TxOptions): void {
  if (options.isolation !== undefined && !Object.hasOwn(BEGIN, options.isolation)) {
    refuseValue(
      "tx()",
      "the option `isolation`",
      options.isolation,
      `Pass one of: ${Object.keys(BEGIN).join(", ")}.`,
    );
  }
  const { retry } = options;
  if (retry !== undefined && (!Number.isInteger(retry) || retry < 0)) {
    fail(
      "OKM1121",
      "retry must be an integer from 0 up.",
      "Pass retry: 3, a whole number from 0 up.",
    );
  }
}

/** The outermost `tx()`: reserve a connection, run, retry on a declared serialization failure or deadlock. */
async function outer(
  session: Session,
  fn: (t: unknown) => Promise<unknown>,
  options: TxOptions,
  raw?: true,
): Promise<unknown> {
  const pool = session.pool;
  if (pool.reserve === undefined || pool.capabilities.transactions !== "interactive") {
    throw new OkmError(
      "OKM1111",
      "tx() needs a driver that can reserve one connection, and this driver cannot.",
      withHttp(session.http, {
        fix: { summary: "Use batch() for an atomic unit on this driver." },
      }),
    );
  }
  await session.connected;
  // A client under `rlsTenancy` and a session role verifies the role here, on its own pool, before this
  // transaction holds a connection. The check opens a transaction of its own and may need a second connection.
  await (bare(pool) as { okmEnsure?: () => Promise<void> }).okmEnsure?.();
  const started = Date.now();
  const limit =
    options.timeout === undefined
      ? session.timeouts?.transaction
      : requireDuration(options.timeout, "tx()", "timeout");
  const deadline = limit === undefined ? undefined : started + limit;
  const retries = options.retry ?? 0;
  // A call's own `onLostCommit` replaces the connect default, which `connect` has already checked.
  const resolve =
    options.onLostCommit === undefined
      ? session.txOutcome === "resolve"
      : outcomeOption(options.onLostCommit, bare(pool), "tx()") === "resolve";
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await once(session, fn, options, deadline, raw, resolve);
    } catch (error) {
      const kind = error instanceof OkmError ? error.kind : undefined;
      if (attempt >= retries || (kind !== "serialization" && kind !== "deadlock")) throw error;
      await pause(attempt);
      if (options.signal?.aborted === true) throw cancelled();
      if (deadline !== undefined && Date.now() >= deadline) throw timedOut();
    }
  }
}

/** A short random wait before a retry, so two transactions that collided do not collide again. */
function pause(attempt: number): Promise<void> {
  const ms = Math.random() * Math.min(100, 4 * 2 ** attempt);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cancelled(): OkmError {
  return new OkmError("cancelled", "The transaction was cancelled.", { kind: "cancelled" });
}

/** Reads `aborted` again. A narrowed check does not see an abort that landed during `await`. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function timedOut(): OkmError {
  return new OkmError("timeout", "The transaction timed out.", { kind: "timeout" });
}

/** One attempt: one reserved connection, one transaction. */
async function once(
  session: Session,
  fn: (t: unknown) => Promise<unknown>,
  options: TxOptions,
  deadline: number | undefined,
  raw: true | undefined,
  resolve: boolean,
): Promise<unknown> {
  const signal = options.signal;
  if (signal?.aborted === true) throw cancelled();
  if (deadline !== undefined && Date.now() >= deadline) throw timedOut();
  const conn = await claim(session, signal, deadline);
  const frame = new Frame(
    conn,
    session.timeouts?.idleInTransaction,
    signal !== undefined || deadline !== undefined,
  );
  const after: After[] = [];
  const emit = session.o?.w["~emit"];
  const observer =
    emit !== undefined && session.o !== undefined ? emit.resolveObserver(session.o) : undefined;
  const host = { hookm: session.hookm, observer, scope: frame };
  const hear = session.hookm !== undefined || session.logger !== undefined ? hookm : undefined;
  const onAbort = (): void => frame.stop(cancelled());
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer =
    deadline === undefined
      ? undefined
      : setTimeout(() => frame.stop(timedOut()), deadline - Date.now());
  let began = false;
  let committing = false;
  let committed = false;
  // Set when the server settled a COMMIT whose answer was lost (`onLostCommit: LostCommit.resolve`).
  const settled: { resolved?: "committed" | "rolled_back" } = {};
  try {
    // An abort that already happened does not fire the listener just added.
    // These throws stay inside the try so finally releases the connection and clears the timer.
    if (isAborted(signal)) throw cancelled();
    if (deadline !== undefined && Date.now() >= deadline) throw timedOut();
    await step(
      session,
      frame,
      options.isolation === undefined ? "BEGIN" : BEGIN[options.isolation],
    );
    began = true;
    if (emit !== undefined) emit.emitPhase(host, "start", 0);
    else hear?.phase(session.hookm, "start", 0);
    frame.arm();
    const inner = held(session, frame, after, 0, frame.gate);
    const value = await enclose(frame.gate, frame, fn, raw === true ? inner : openClient(inner));
    await settleScope(frame.gate, frame, undefined);
    frame.rest();
    // The id is read before COMMIT, so a failure here still has a transaction to roll back.
    const id = resolve ? await assigned(session, frame) : undefined;
    committing = true;
    await commit(session, frame, id, settled);
    committed = true;
    return value;
  } catch (error) {
    // Closed before ROLLBACK is sent: a statement issued from here on is refused, not queued behind it.
    frame.gate.close();
    if (began && !committed) {
      // Statements the callback left running finish first, so ROLLBACK cannot pass one the driver has
      // not written yet. A stop does not wait: it aborts them, or closes the connection below.
      if (!committing && frame.stopped === undefined) await ended(frame.gate, frame);
      // A failed COMMIT has ended the transaction already, and a lost one leaves no connection to ask.
      // A stop with a statement still running closes the connection instead: a ROLLBACK sent now
      // could pass a statement the driver has not written yet, which would then run on its own.
      const closed = !committing && frame.stopped !== undefined && frame.busy() && discard(conn);
      if (!committing && !closed) await frame.conn.execute("ROLLBACK").catch(() => undefined);
      if (error instanceof OkmError && error.kind === "outcome_unknown") {
        emit?.emitPhase(host, "rolled_back", 0, undefined, { unknown: true });
      } else if (emit !== undefined) {
        emit.emitPhase(host, "rolled_back", 0, undefined, settled);
      } else {
        hear?.phase(session.hookm, "rolled_back", 0, settled.resolved);
      }
    }
    return await failWith(session, error);
  } finally {
    frame.rest();
    frame.done = true;
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    try {
      await conn.release();
    } catch (error) {
      hear?.report(session, error);
    }
    if (committed) {
      if (emit !== undefined) emit.emitPhase(host, "commit", 0, undefined, settled);
      else hear?.phase(session.hookm, "commit", 0, settled.resolved);
      await run(session, after, hear);
    }
  }
}

/** Marks the connection to be closed on release. `false` when the driver has no way to, and the caller rolls back. */
function discard(conn: DriverConnection): boolean {
  const close: unknown = Reflect.get(conn, DISCARD);
  if (typeof close !== "function") return false;
  (close as () => void).call(conn);
  return true;
}

/**
 * Runs the callback and closes the scope's gate the moment its promise settles, so a statement a
 * branch issues after that is refused. Rejects when the transaction is stopped, so a callback that
 * never settles does not hold it.
 */
function enclose(
  gate: Gate,
  frame: Frame,
  fn: (t: unknown) => unknown,
  client: unknown,
): Promise<unknown> {
  const running = Promise.resolve(fn(client));
  const close = (): void => gate.close();
  running.then(close, close);
  return Promise.race([running, frame.halt]);
}

/** Waits until nothing the scope handed out is left running. A stop ends the wait: it aborts them. */
async function ended(gate: Gate, frame: Frame): Promise<void> {
  await Promise.race([gate.idle(), frame.halt]).catch(() => undefined);
}

/**
 * After a callback returned: the statements it left running finish before the scope ends, and a
 * failure of one fails the scope. A statement is in the scope when it was handed to the driver
 * before the callback returned.
 *
 * @param saved - The failure the scope started with. A nested scope goes on after an earlier one
 */
async function settleScope(gate: Gate, frame: Frame, saved: unknown): Promise<void> {
  await Promise.race([gate.idle(), frame.halt]);
  frame.running();
  if (frame.failed !== saved) throw frame.failed;
  if (gate.lost !== undefined) throw gate.lost.error;
}

/** Reserves, or rejects on abort or deadline during the wait. A late connection is released without BEGIN. */
function claim(
  session: Session,
  signal: AbortSignal | undefined,
  deadline: number | undefined,
): Promise<DriverConnection> {
  if (signal === undefined && deadline === undefined) return reserve(session);
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = reserve(session);
  void pending.catch(() => undefined);
  return new Promise((resolve, reject) => {
    const clear = (): void => {
      signal?.removeEventListener("abort", onAbort);
      if (timer !== undefined) clearTimeout(timer);
    };
    const lose = (error: OkmError): void => {
      if (settled) return;
      settled = true;
      clear();
      reject(error);
    };
    const onAbort = (): void => lose(cancelled());
    if (deadline !== undefined) {
      timer = setTimeout(() => lose(timedOut()), Math.max(0, deadline - Date.now()));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (connection) => {
        const late =
          settled || signal?.aborted === true || (deadline !== undefined && Date.now() >= deadline);
        if (!late) {
          settled = true;
          clear();
          resolve(connection);
          return;
        }
        void connection.release().catch(() => undefined);
        if (!settled) lose(signal?.aborted === true ? cancelled() : timedOut());
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clear();
        reject(error);
      },
    );
  });
}

/** Reserves the connection. A failure is mapped here: OKM1846 passes through, anything else is a driver error. */
async function reserve(session: Session): Promise<DriverConnection> {
  try {
    return await (session.pool.reserve as () => Promise<DriverConnection>)();
  } catch (error) {
    return failWith(session, error);
  }
}

/** Runs one control statement on the connection, outside the facade. */
function step(session: Session, frame: Frame, text: string): Promise<ExecuteResult> {
  return frame.conn.execute(text).catch((error: unknown) => failWith(session, error));
}

/** The id the server gave this transaction, or `undefined` when it has written nothing. */
async function assigned(session: Session, frame: Frame): Promise<string | undefined> {
  const result = await step(session, frame, "select pg_current_xact_id_if_assigned()::text");
  const id = result.rows[0]?.[0];
  return typeof id === "string" ? id : undefined;
}

/**
 * Commits. A connection that goes away while COMMIT is on the wire leaves the
 * outcome unknown (OKM1401): the commit may have landed. It is never retried.
 *
 * With `LostCommit.resolve` and a transaction that wrote something (`id`), the primary is asked
 * before giving up. `committed` returns as a commit; `rolled_back` rethrows the lost connection as the
 * failure it was; anything else is `outcome_unknown`. A transaction that wrote nothing (`id`
 * absent) has nothing to ask about.
 */
async function commit(
  session: Session,
  frame: Frame,
  id: string | undefined,
  settled: { resolved?: "committed" | "rolled_back" },
): Promise<void> {
  try {
    // A driver that can commit and clear the session in one message offers it. `ROLLBACK`, and a
    // `COMMIT` that fails, still go through `release()`, which clears the session.
    const joined: unknown = Reflect.get(frame.conn, COMMIT_RESET);
    if (typeof joined === "function") await (joined as () => Promise<unknown>).call(frame.conn);
    else await frame.conn.execute("COMMIT");
  } catch (error) {
    if (!isConnectionLost(error)) throw error;
    const seen =
      id === undefined
        ? undefined
        : await import("./tx-probe.js").then((mod) =>
            mod.settle(bare(session.pool), id, () => frame.stopped !== undefined),
          );
    if (seen === "committed") {
      settled.resolved = "committed";
      return;
    }
    if (seen === "rolled_back") {
      settled.resolved = "rolled_back";
      throw error;
    }
    const failed = seen === "failed";
    throw new OkmError(
      failed ? "OKM1403" : "OKM1401",
      seen === "unknown"
        ? "The commit was sent and its result never arrived. The server was asked and has not settled it. The transaction may or may not have committed."
        : failed
          ? "The commit was sent and its result never arrived, and the server could not be asked whether it committed."
          : "The commit was sent and its result never arrived. The transaction may or may not have committed.",
      withHttp(session.http, {
        kind: "outcome_unknown",
        cause: error,
        fix: {
          summary: "Check whether the write landed, using an idempotency key, before retrying.",
        },
      }),
    );
  }
}

/** Calls the `afterCommit` callbacks in order. An error is reported and never reaches the caller. */
async function run(
  session: Session,
  after: readonly After[],
  hear: typeof hookm | undefined,
): Promise<void> {
  for (const callback of after) {
    try {
      await callback();
    } catch (error) {
      if (hear !== undefined) hear.report(session, error);
      else report(session, error);
    }
  }
}

/** A `tx()` inside a transaction: a savepoint on the same connection. */
async function nested(
  session: Session,
  fn: (t: unknown) => Promise<unknown>,
  options: TxOptions,
): Promise<unknown> {
  if (Object.keys(options).length > 0) {
    fail(
      "OKM1121",
      "isolation, onLostCommit, retry, timeout, and signal belong to the outermost tx(). A nested tx() is a savepoint on the same transaction.",
    );
  }
  const { state: frame, depth, gate: parent } = session.tx as Held;
  frame.check();
  parent.check();
  // The enclosing scope waits for this one, and fails with it, when its callback returns first.
  parent.hold();
  try {
    return await savepoint(session, fn, frame, depth);
  } catch (error) {
    parent.fail(error);
    throw error;
  } finally {
    parent.free();
  }
}

/** One savepoint: `SAVEPOINT`, the callback on a client of its own gate, then `RELEASE` or `ROLLBACK TO`. */
async function savepoint(
  session: Session,
  fn: (t: unknown) => Promise<unknown>,
  frame: Frame,
  depth: number,
): Promise<unknown> {
  frame.savepoints += 1;
  const gate = new Gate();
  const name = `okm_t${String(frame.savepoints)}`;
  const emit = session.o?.w["~emit"];
  const observer =
    emit !== undefined && session.o !== undefined ? emit.resolveObserver(session.o) : undefined;
  const host = { hookm: session.hookm, observer, scope: frame };
  const hear = emit === undefined && session.hookm !== undefined ? hookm : undefined;
  const saved = frame.failed;
  const after: After[] = [];
  let released = false;
  const hooks = session.pool as {
    okmForgetScope?: (mark?: number) => void;
    okmScopePending?: () => Promise<void> | undefined;
    okmScopeMark?: () => number;
  };
  const pending = hooks.okmScopePending?.();
  if (pending !== undefined) await pending;
  const mark = hooks.okmScopeMark?.();
  try {
    await step(session, frame, `SAVEPOINT ${name}`);
    if (emit !== undefined) emit.emitPhase(host, "start", depth + 1, name);
    else hear?.phase(session.hookm, "start", depth + 1);
    const t = openClient(held(session, frame, after, depth + 1, gate));
    const value = await enclose(gate, frame, fn, t);
    await settleScope(gate, frame, saved);
    await step(session, frame, `RELEASE SAVEPOINT ${name}`);
    released = true;
    if (emit !== undefined) emit.emitPhase(host, "commit", depth + 1, name);
    else hear?.phase(session.hookm, "commit", depth + 1);
    (session.tx as Held).after.push(...after);
    return value;
  } catch (error) {
    gate.close();
    // Statements the callback left running finish first. A stop that lands meanwhile ends the wait.
    if (!released && frame.stopped === undefined) await ended(gate, frame);
    if (!released && frame.stopped === undefined) {
      // The savepoint absorbs the failure: the transaction goes on if the caller handles the error.
      await frame.conn.execute(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => undefined);
      hooks.okmForgetScope?.(mark);
      frame.failed = saved;
      if (emit !== undefined) emit.emitPhase(host, "rolled_back", depth + 1, name);
      else hear?.phase(session.hookm, "rolled_back", depth + 1);
    }
    return await failWith(session, error);
  }
}

/**
 * The session of the client a transaction (or a savepoint) hands out.
 *
 * Its pool is a facade over the reserved connection. `extras` are the methods only
 * this client has: `afterCommit`, `advisoryLock`, and `notify`.
 */
function held(session: Session, frame: Frame, after: After[], depth: number, gate: Gate): Session {
  const base = session.pool;
  const verify = (): void => {
    frame.check();
    gate.check();
  };
  // Work that must not run inside this transaction, such as the RLS role check, reads the pool under it here.
  const under = bare(base);
  const pool: DriverPool = depth === 0 ? facade(base, frame) : nestedPool(base, under, frame, gate);
  Object.defineProperty(pool, UNDER_TX, {
    value: depth === 0 ? under : (under as { [UNDER_TX]?: DriverPool })[UNDER_TX],
  });
  const next: Session = {
    ...session,
    pool,
    ownsPool: false,
    tx: {
      depth,
      state: frame,
      gate,
      after,
      extras: {
        afterCommit(callback: After) {
          if (typeof callback !== "function") {
            fail(
              "OKM1121",
              "afterCommit expects a function.",
              "Pass a function: tx.afterCommit(() => send(email)).",
            );
          }
          verify();
          after.push(callback);
        },
        async notify(channel: string, ...rest: unknown[]) {
          if (rest.length > 0) {
            refuseValue(
              "notify()",
              "its second argument",
              rest[0],
              "Call notify(channel) with the channel only. The wake carries no payload: the listener reads the rows.",
            );
          }
          if (
            typeof channel !== "string" ||
            channel.length === 0 ||
            new TextEncoder().encode(channel).length > 63
          ) {
            fail(
              "OKM1121",
              "A watch channel must be 1 to 63 bytes.",
              "Use a channel name of 1 to 63 bytes, such as jobs.",
            );
          }
          verify();
          await pool.execute("select pg_notify($1, '')", [channel]);
        },
        async advisoryLock(key: string | number | bigint, options?: LockCall) {
          const wait = waitOf(options);
          const [text, wire] = lockKey(key, wait !== undefined);
          try {
            const result = await pool.execute(text, [wire], callOf(options));
            if (wait === undefined) return undefined;
            // `pg_try_advisory_xact_lock` answers one boolean cell, `t` or `f` on the wire.
            const taken = result.rows[0]?.[0] === "t";
            if (wait === "skip") return taken;
            if (!taken) throw busy();
            return undefined;
          } catch (error) {
            return await failWith(next, error);
          }
        },
      },
    } as Held,
  };
  return next;
}

/** The pool of the transaction's connection. Every statement of every scope ends here. */
function facade(base: DriverPool, frame: Frame): DriverPool {
  const guarded = async <T>(call: () => Promise<T>, whole: boolean): Promise<T> => {
    frame.check();
    frame.gate.hold();
    frame.enter();
    try {
      return await call();
    } catch (error) {
      frame.note(error, whole);
      frame.gate.fail(error);
      throw error;
    } finally {
      frame.leave();
      frame.gate.free();
    }
  };
  return {
    capabilities: base.capabilities,
    execute: (text: string, params?: readonly WireValue[], options?: ExecuteOptions) => {
      if (options?.route === "replica") replicaInside();
      return guarded(() => frame.conn.execute(text, params, stoppable(frame, options)), false);
    },
    batch: (statements: readonly Statement[], options?: ExecuteOptions) => {
      if (options?.route === "replica") replicaInside();
      return guarded(() => frame.conn.batch(statements, stoppable(frame, options)), true);
    },
    stats: () => base.stats(),
    close: () => Promise.resolve(),
  };
}

/**
 * The pool of a nested scope: the pool under every wrapper, behind the scope's own gate.
 *
 * It sits where the scope wrappers reserve from, so a client derived from the scope's client (a
 * tenant, a setting) stays under the gate, and every scope of the connection shares one wrapper state.
 */
function nestedPool(base: DriverPool, under: DriverPool, frame: Frame, gate: Gate): DriverPool {
  const guarded = async <T>(call: () => Promise<T>): Promise<T> => {
    frame.check();
    gate.check();
    gate.hold();
    try {
      return await call();
    } catch (error) {
      gate.fail(error);
      throw error;
    } finally {
      gate.free();
    }
  };
  return gated(
    {
      capabilities: base.capabilities,
      execute: (text, params, options) => guarded(() => under.execute(text, params, options)),
      batch: (statements, options) => guarded(() => under.batch(statements, options)),
      stats: () => base.stats(),
      close: () => Promise.resolve(),
    },
    under,
  );
}

/**
 * Adds the transaction's own signal to a statement's options, so stopping the
 * transaction cancels the statement in flight. A transaction nothing can stop
 * leaves the statement as the caller wrote it.
 */
function stoppable(frame: Frame, options: ExecuteOptions | undefined): ExecuteOptions | undefined {
  const own = frame.signal;
  if (own === undefined) return options;
  return {
    ...options,
    signal: options?.signal === undefined ? own : AbortSignal.any([options.signal, own]),
  };
}

/**
 * The statement and the wire value for `pg_advisory_xact_lock`. A string is hashed to 64 bits.
 * `attempt` takes `pg_try_advisory_xact_lock`, which answers at once with whether it got the lock.
 */
function lockKey(key: string | number | bigint, attempt: boolean): readonly [string, string] {
  const call = attempt ? "pg_try_advisory_xact_lock" : "pg_advisory_xact_lock";
  if (typeof key === "string") {
    return [`select ${call}(hashtextextended($1, 0))`, key];
  }
  const fits =
    typeof key === "number"
      ? Number.isSafeInteger(key)
      : typeof key === "bigint" && key >= -(2n ** 63n) && key < 2n ** 63n;
  if (!fits)
    fail(
      "OKM1121",
      "advisoryLock takes a string, a safe integer, or a bigint that fits in 64 bits.",
      'Pass a string such as "invoice:42", or an integer key.',
    );
  return [`select ${call}($1::bigint)`, String(key)];
}

/** `advisoryLock` options: a call's own, and `wait`. */
type LockCall = CallOptions & { readonly wait?: unknown };

/**
 * Reads `wait` from `advisoryLock` options.
 *
 * @returns `"skip"` or `"nowait"`, or `undefined` when the call waits for the lock
 */
function waitOf(options: LockCall | undefined): "nowait" | "skip" | undefined {
  closedKeys("advisoryLock()", options, ["signal", "timeout", "route", "wait"]);
  return closedValue(
    "advisoryLock()",
    "wait",
    options?.wait,
    "~wait",
    ["nowait", "skip"],
    WAIT_FIX,
  );
}

/** The failure `Wait.nowait` raises when the lock is taken: SQLSTATE 55P03, as `find` gets from `NOWAIT`. */
function busy(): DriverError {
  return new DriverError("could not obtain lock on advisory lock", { sqlstate: "55P03" });
}

function callOf(options: CallOptions | undefined): ExecuteOptions | undefined {
  if (options?.signal !== undefined && !(options.signal instanceof AbortSignal)) {
    refuseValue("advisoryLock()", "the option `signal`", options.signal, "Pass an AbortSignal.");
  }
  const route = (options as { readonly route?: unknown } | undefined)?.route;
  if (route !== undefined && route !== "primary" && route !== "replica") {
    refuseValue("advisoryLock()", "the option `route`", route, 'Pass "primary" or "replica".');
  }
  if (
    options?.signal === undefined &&
    options?.timeout === undefined &&
    options?.route === undefined
  ) {
    return undefined;
  }
  return {
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    ...(options?.timeout !== undefined
      ? { timeout: requireDuration(options.timeout, "advisoryLock()", "timeout") }
      : {}),
    ...(options?.route !== undefined ? { route: options.route } : {}),
  };
}

/** OKM1840. A transaction already holds the primary. */
function replicaInside(): never {
  throw new OkmError("OKM1840", "This operation needs the primary.", {
    fix: {
      summary:
        "Run the operation on the primary. Writes, batch, locks, and tx() never go to a replica.",
    },
  });
}
