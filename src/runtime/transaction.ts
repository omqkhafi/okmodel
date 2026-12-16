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
 *
 * It counts the statements handed to the driver apart from the nested scopes still open under it. A
 * scope that ends in failure waits for the statements only: a nested callback that has not
 * returned holds neither the connection nor a row lock of the transaction that is rolling back. A
 * scope that ends in success waits for both.
 */
class Gate {
  closed = false;
  /** The scope's failure path has begun. Nothing under it sends an ending statement from then on. */
  over = false;
  /** The scope's `tx()` has settled. */
  ended = false;
  /** A savepoint that is no longer on the server: released by an older one's `RELEASE`, or undone by a rollback. */
  gone: "merged" | "undone" | undefined = undefined;
  /** The first error of a statement that ended after the gate closed, whoever was waiting for it. */
  lost: { readonly error: unknown } | undefined = undefined;
  /** Set when the scope's work was undone beside its back, or can no longer be undone. Its `tx()` rejects with it. */
  broken: { readonly error: unknown } | undefined = undefined;
  /** The scopes outside this savepoint that ran a statement while it was open. */
  outside: Set<Gate> | undefined = undefined;
  readonly up: Gate | undefined;
  private statements = 0;
  private scopes = 0;
  private waiting: { readonly scopes: boolean; readonly resume: () => void }[] = [];

  constructor(up?: Gate) {
    this.up = up;
  }

  close(): void {
    this.closed = true;
  }

  /** Throws when the scope has ended, or when its work was undone. */
  check(): void {
    if (this.broken !== undefined) throw this.broken.error;
    if (this.closed) throw finished();
  }

  /** Whether an enclosing scope has begun to roll back, so this scope can send nothing to the connection. */
  cut(): boolean {
    for (let scope = this.up; scope !== undefined; scope = scope.up) if (scope.over) return true;
    return false;
  }

  /** Whether this scope is `scope` or runs under it. */
  within(scope: Gate): boolean {
    return this === scope || (this.up !== undefined && this.up.within(scope));
  }

  /** The nearest scope, from this one up, whose `tx()` has not settled. */
  live(): Gate {
    return this.ended && this.up !== undefined ? this.up.live() : this;
  }

  /** Marks the scope's work as undone or not undoable. Its `tx()` rejects with `error`. */
  poison(error: unknown): void {
    if (!this.over) this.broken ??= { error };
  }

  /** A statement is handed to the driver. */
  begin(): void {
    this.statements += 1;
  }

  /** That statement has settled. */
  end(): void {
    this.statements -= 1;
    this.wake();
  }

  /** A nested scope opens. */
  nest(): void {
    this.scopes += 1;
  }

  /** That nested scope has settled. */
  unnest(): void {
    this.scopes -= 1;
    this.wake();
  }

  private wake(): void {
    if (this.waiting.length === 0) return;
    const waiting = this.waiting;
    this.waiting = [];
    for (const each of waiting) {
      if (this.quiet(each.scopes)) each.resume();
      else this.waiting.push(each);
    }
  }

  private quiet(scopes: boolean): boolean {
    return this.statements === 0 && (!scopes || this.scopes === 0);
  }

  /** Records a failure of something that ended after the gate closed. */
  fail(error: unknown): void {
    if (this.closed) this.lost ??= { error };
  }

  /**
   * Resolves once nothing handed out by this scope is left running.
   *
   * @param scopes - Also wait for the nested scopes that are still open
   */
  idle(scopes: boolean): Promise<void> {
    if (this.quiet(scopes)) return Promise.resolve();
    return new Promise((resume) => this.waiting.push({ scopes, resume }));
  }
}

/** The refusal of a scope that has ended. */
function finished(): OkmError {
  return new OkmError(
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

/** OKM1956. A nested `tx()` rolled back and took statements of an enclosing scope with it. */
function undoneBeside(): OkmError {
  return new OkmError(
    "OKM1956",
    "A nested tx() rolled back while statements from its enclosing transaction ran beside it. Those statements ran inside the nested savepoint and were undone with it, so this transaction was rolled back instead of committing part of its work.",
    {
      fix: {
        summary:
          "Await the nested tx() before using the enclosing client, or issue the statement on the client the nested callback received.",
      },
    },
  );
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
  /** The savepoints on the server, in the order `SAVEPOINT` was sent. */
  readonly open: Gate[] = [];
  /** Aborts the statements in flight. Present only when something can stop the transaction. */
  readonly signal: AbortSignal | undefined;
  private readonly abort: AbortController | undefined;
  private active = 0;
  private drained: (() => void)[] = [];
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
    if (this.active !== 0) return;
    this.arm();
    const drained = this.drained;
    this.drained = [];
    for (const resume of drained) resume();
  }

  /** Resolves once no statement is in flight, or is `undefined` when none is. */
  quiet(): Promise<void> | undefined {
    if (this.active === 0) return undefined;
    return new Promise((resume) => this.drained.push(resume));
  }

  /**
   * A statement of scope `from` is handed to the driver. It runs inside every savepoint that is open
   * and that `from` is not part of, so that savepoint's rollback undoes it.
   */
  touch(from: Gate): void {
    for (let index = 0; index < this.open.length; index += 1) {
      const savepoint = this.open[index] as Gate;
      if (!from.within(savepoint)) (savepoint.outside ??= new Set()).add(from);
    }
  }

  /**
   * `RELEASE SAVEPOINT` of `savepoint` is about to be sent. It also releases every savepoint opened
   * after it, and their statements stay in the enclosing scope.
   */
  release(savepoint: Gate): void {
    const at = this.open.indexOf(savepoint);
    if (at < 0) return;
    for (const later of this.open.slice(at + 1)) later.gone = "merged";
    this.open.length = at;
  }

  /**
   * `ROLLBACK TO SAVEPOINT` of `savepoint` is about to be sent.
   *
   * It undoes every statement sent since `SAVEPOINT`, and destroys every savepoint opened after it.
   * A scope outside it that ran a statement meanwhile, and every such savepoint that is not under it,
   * lost work it did not choose to lose: each one fails, so its `tx()` rejects and rolls back.
   */
  rollback(savepoint: Gate): void {
    const lost = new Set<Gate>();
    for (const scope of savepoint.outside ?? []) lost.add(scope.live());
    const at = this.open.indexOf(savepoint);
    if (at >= 0) {
      for (const later of this.open.slice(at + 1)) {
        later.gone = "undone";
        if (!later.within(savepoint)) lost.add(later);
      }
      this.open.length = at;
    }
    if (lost.size === 0) return;
    const error = undoneBeside();
    for (const scope of lost) scope.poison(error);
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
    frame.gate.over = true;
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

/**
 * Waits until every statement the scope handed to the driver has finished. A stop ends the wait: it
 * aborts them. A nested scope that is still open is not waited for, so a rollback does not hold the
 * connection and its locks for a callback that has no statement running.
 */
async function ended(gate: Gate, frame: Frame): Promise<void> {
  await Promise.race([gate.idle(false), frame.halt]).catch(() => undefined);
}

/**
 * After a callback returned: the statements it left running finish before the scope ends, and a
 * failure of one fails the scope. A statement is in the scope when it was handed to the driver
 * before the callback returned.
 *
 * It also throws the error of a scope whose work was undone beside its back (OKM1956), or that
 * can no longer be undone, so the scope rolls back instead of committing part of its work.
 *
 * @param saved - The failure the scope started with. A nested scope goes on after an earlier one
 */
async function settleScope(gate: Gate, frame: Frame, saved: unknown): Promise<void> {
  await Promise.race([gate.idle(true), frame.halt]);
  frame.running();
  if (frame.failed !== saved) throw frame.failed;
  if (gate.broken !== undefined) throw gate.broken.error;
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
  parent.nest();
  try {
    return await savepoint(session, fn, frame, depth, parent);
  } catch (error) {
    parent.fail(error);
    throw error;
  } finally {
    parent.unnest();
  }
}

/**
 * Throws when a new savepoint cannot start: the transaction was stopped or has ended, an enclosing
 * scope is rolling back, or an enclosing scope's work was undone.
 */
function reopen(frame: Frame, up: Gate): void {
  frame.running();
  if (frame.done || up.over || up.cut()) throw finished();
  for (let scope: Gate | undefined = up; scope !== undefined; scope = scope.up) {
    if (scope.broken !== undefined) throw scope.broken.error;
  }
}

/**
 * One savepoint: `SAVEPOINT`, the callback on a client of its own gate, then `RELEASE` or `ROLLBACK TO`.
 *
 * A savepoint that ends after its enclosing scope began to roll back sends neither: the connection is
 * about to be, or already is, back in the pool. A savepoint that an older sibling's `RELEASE` released
 * sends no `RELEASE` of its own, and when it fails it fails its parent, because its writes cannot be
 * undone any more.
 */
async function savepoint(
  session: Session,
  fn: (t: unknown) => Promise<unknown>,
  frame: Frame,
  depth: number,
  up: Gate,
): Promise<unknown> {
  frame.savepoints += 1;
  const gate = new Gate(up);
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
  // A statement already handed to the driver finishes before SAVEPOINT is sent, so none reaches the
  // wire behind it and lands inside the savepoint. Code that awaits each call never waits here.
  for (let busy = frame.quiet(); busy !== undefined; busy = frame.quiet()) {
    await Promise.race([busy, frame.halt]);
  }
  reopen(frame, up);
  const mark = hooks.okmScopeMark?.();
  frame.open.push(gate);
  try {
    await step(session, frame, `SAVEPOINT ${name}`);
    if (emit !== undefined) emit.emitPhase(host, "start", depth + 1, name);
    else hear?.phase(session.hookm, "start", depth + 1);
    const t = openClient(held(session, frame, after, depth + 1, gate));
    const value = await enclose(gate, frame, fn, t);
    await settleScope(gate, frame, saved);
    if (gate.cut() || frame.done) throw finished();
    if (gate.gone === undefined) {
      frame.release(gate);
      await step(session, frame, `RELEASE SAVEPOINT ${name}`);
    }
    released = true;
    if (emit !== undefined) emit.emitPhase(host, "commit", depth + 1, name);
    else hear?.phase(session.hookm, "commit", depth + 1);
    (session.tx as Held).after.push(...after);
    return value;
  } catch (error) {
    gate.close();
    gate.over = true;
    // Statements the callback left running finish first. A stop that lands meanwhile ends the wait.
    if (!released && frame.stopped === undefined) await ended(gate, frame);
    if (!released && frame.stopped === undefined) {
      if (gate.gone === "merged") {
        // The savepoint went with an older one's RELEASE and its writes are in the parent now.
        up.poison(error);
      } else if (gate.gone === undefined && !gate.cut() && !frame.done) {
        // The savepoint absorbs the failure: the transaction goes on if the caller handles the error.
        frame.rollback(gate);
        await frame.conn.execute(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => undefined);
        hooks.okmForgetScope?.(mark);
        frame.failed = saved;
      }
      if (emit !== undefined) emit.emitPhase(host, "rolled_back", depth + 1, name);
      else hear?.phase(session.hookm, "rolled_back", depth + 1);
    }
    return await failWith(session, error);
  } finally {
    gate.ended = true;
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

/** The key a transaction's pools carry for the entry that is told which scope a statement comes from. */
const ENTRY = Symbol.for("okmodel.tx.entry");

/** `execute` and `batch` of a transaction pool, with the scope of the statement as the first argument. */
type Entry = {
  execute(
    from: Gate,
    text: string,
    params?: readonly WireValue[],
    options?: ExecuteOptions,
  ): ReturnType<DriverPool["execute"]>;
  batch(
    from: Gate,
    statements: readonly Statement[],
    options?: ExecuteOptions,
  ): ReturnType<DriverPool["batch"]>;
};

/**
 * Hands `pool` its entry. A nested scope's pool calls the entry of the pool under it and passes the
 * scope along in the same call, so a statement keeps the scope of the client it was issued on through
 * every wrapper (tenant, session settings) between the client and the connection.
 */
function entered(pool: DriverPool, entry: Entry): DriverPool {
  Object.defineProperty(pool, ENTRY, { value: entry });
  return pool;
}

/** The pool of the transaction's connection. Every statement of every scope ends here. */
function facade(base: DriverPool, frame: Frame): DriverPool {
  const guarded = async <T>(from: Gate, call: () => Promise<T>, whole: boolean): Promise<T> => {
    frame.check();
    frame.gate.begin();
    frame.enter();
    frame.touch(from);
    try {
      return await call();
    } catch (error) {
      frame.note(error, whole);
      frame.gate.fail(error);
      throw error;
    } finally {
      frame.leave();
      frame.gate.end();
    }
  };
  const entry: Entry = {
    execute: (from, text, params, options) => {
      if (options?.route === "replica") replicaInside();
      return guarded(
        from,
        () => frame.conn.execute(text, params, stoppable(frame, options)),
        false,
      );
    },
    batch: (from, statements, options) => {
      if (options?.route === "replica") replicaInside();
      return guarded(from, () => frame.conn.batch(statements, stoppable(frame, options)), true);
    },
  };
  return entered(
    {
      capabilities: base.capabilities,
      execute: (text, params, options) => entry.execute(frame.gate, text, params, options),
      batch: (statements, options) => entry.batch(frame.gate, statements, options),
      stats: () => base.stats(),
      close: () => Promise.resolve(),
    },
    entry,
  );
}

/**
 * The pool of a nested scope: the pool under every wrapper, behind the scope's own gate.
 *
 * It sits where the scope wrappers reserve from, so a client derived from the scope's client (a
 * tenant, a setting) stays under the gate, and every scope of the connection shares one wrapper state.
 */
function nestedPool(base: DriverPool, under: DriverPool, frame: Frame, gate: Gate): DriverPool {
  const below = (under as { [ENTRY]?: Entry })[ENTRY] as Entry;
  const guarded = async <T>(call: () => Promise<T>): Promise<T> => {
    frame.check();
    gate.check();
    gate.begin();
    try {
      return await call();
    } catch (error) {
      gate.fail(error);
      throw error;
    } finally {
      gate.end();
    }
  };
  const entry: Entry = {
    execute: (from, text, params, options) =>
      guarded(() => below.execute(from, text, params, options)),
    batch: (from, statements, options) => guarded(() => below.batch(from, statements, options)),
  };
  return gated(
    entered(
      {
        capabilities: base.capabilities,
        execute: (text, params, options) => entry.execute(gate, text, params, options),
        batch: (statements, options) => entry.batch(gate, statements, options),
        stats: () => base.stats(),
        close: () => Promise.resolve(),
      },
      entry,
    ),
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
