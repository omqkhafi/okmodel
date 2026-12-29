/**
 * Level-triggered `watch`.
 *
 * NOTIFY is a hint. The handler runs at start, after a wake, after reconnect,
 * and at least every `maxLag` when the database moved: a floor run is skipped
 * when the WAL is where it was before the last completed run. A wake handler
 * is told which of the four caused the run. A live read calls `find` on the same session
 * and invokes the handler when the hashed rows differ from the last run that
 * finished. A hub counts wakes. A shared read is joinable only when that
 * count is still the one it started with, so a wake is never answered by a
 * read that started earlier. Identical reads still share one query when no
 * wake lands during it.
 *
 * The listen connection, the heartbeat, and the reconnect live in one hub per
 * process and URL. A driver without a push mark, a failed delivery self-test,
 * or a lost socket degrades to `poll` and warns once.
 * A hub that closes while it connects closes the socket it opened and says
 * nothing: no warning, no heartbeat, no reconnect.
 *
 * `stop()` from outside waits for the handler already running. `close()` waits for it for
 * five seconds, then leaves it: no handler runs after it, and the pool ends its statements.
 * `stop()` from
 * that handler or its `onError` only marks the watch stopped. The handler
 * finishes, and nothing from that watch runs after it. The distinction uses
 * `AsyncLocalStorage`, read from `process.getBuiltinModule` when a watch
 * opens. A runtime without that method keeps the outside wait, including
 * from inside the handler.
 */

import { connectionClause } from "../contracts/connection-text.js";
import type { DriverPool, ExecuteResult } from "../contracts/driver.js";
import { OkmError } from "../contracts/error.js";
import {
  closedKeys,
  invalidOption,
  readTag,
  refuseOption,
  refuseValue,
  requireDuration,
} from "../contracts/option.js";
import { sha256 } from "../contracts/sha256.js";
import { PUSH_DRIVER } from "../adapters/capabilities.js";
import { poolerUrlSignal, sessionUrlFor } from "../dialects/pg/pooler-url.js";
import { parseKeep } from "../dialects/pg/watch-keep.js";
import { watchChannel } from "../dialects/pg/watch-channel.js";
import { statementTables } from "./watch-tables.js";
import {
  openRegisteredListen,
  runRead,
  type ListenSocket,
  type ListenTls,
  stampSite,
  type Session,
} from "./client.js";
import { loadConnectionUrl, type SslOption } from "./connect-options.js";
import { quoteChannel, withTimeout } from "./listen-socket.js";
import type { CallScope } from "./plan.js";
import type { FeedFn, NamedCall, Op, RowHandlers } from "./watch-rows.js";
import { fromOf } from "./watch-from.js";
import { keyOf } from "./watch-key.js";
import { walPosition } from "./watch-gate.js";
import type {
  WakeCause,
  WatchOptions,
  WatchState,
  WatchStats,
  WatchSubscription,
  WatchWake,
} from "./types.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let closedClientModule: Promise<typeof import("../contracts/closed-client.js")> | undefined;
let watchFeedModule: Promise<typeof import("./watch-feed.js")> | undefined;
let withinModule: Promise<typeof import("../contracts/within.js")> | undefined;

/** How long a delivery self-test waits for its private ping. */
const SELF_TEST_MS = 800;

/** Heartbeat interval on the listen connection. */
const HEARTBEAT_MS = 30_000;

/** A heartbeat that takes longer than this drops the socket. */
const HEARTBEAT_TIMEOUT_MS = 10_000;

/** Default maximum lag. */
const EVERY_DEFAULT_MS = 30_000;

/** `every` cannot be shorter than this, and cannot be turned off. */
const EVERY_MIN_MS = 1_000;

/** Keys every subscription takes. A named subscription also takes {@link NAMED_KEYS}. */
const OPTION_KEYS = ["maxLag", "throttle", "signal", "onError", "requirePush"];

/** `every` was the poll floor. `maxLag` is that floor. */
const RENAMED: Readonly<Record<string, string>> = { every: "maxLag" };
const NAMED_KEYS = ["where", "select", "from", "transaction", "truncate", "onResync"];

/** Added to the refusal of an option a table watch does not take: a find key belongs under `query`. */
const FIND_NOTE = "Find options go under `query`.";

/** The keys of a handler object. `truncate` is also an option, and there it is `false`. */
const HANDLER_KEYS = ["insert", "update", "upsert", "delete", "truncate"];

const OPS: readonly Op[] = ["insert", "update", "delete", "truncate"];

type Live = {
  readonly query: Record<string, unknown>;
  readonly handler: (rows: unknown) => unknown;
};

type Wake = {
  readonly handler: (wake: WatchWake) => unknown;
};

type Parsed = {
  readonly live: Live | undefined;
  readonly wake: Wake | undefined;
  readonly feed: NamedCall | undefined;
  readonly channel: string | undefined;
  readonly options: WatchOptions;
};

type Counts = { runs: number; errors: number; wakes: number; queries: number; skips: number };

/** Weakest first. One run that covers several triggers reports the strongest of them. */
const CAUSES: readonly WakeCause[] = ["floor", "start", "reconnect", "notify"];
const FLOOR = 0;
const START = 1;
const RECONNECT = 2;
const NOTIFY = 3;

/** Which driver owns the listen socket: 1 postgres.js, 2 node-postgres, 3 PGlite, 4 Bun.sql. */
type PushKind = 1 | 2 | 3 | 4;

/** What the delivery self-test found, and why. */
type Proof = {
  readonly ok: boolean;
  readonly reason: string;
};

type Hub = {
  readonly key: string;
  /** What the first subscriber called itself, for the polling warning. */
  readonly noun: "watch" | "listen";
  readonly url: string | undefined;
  /** The listen URL derived from a pooled target, as the caller would write it. */
  readonly derived: string | undefined;
  /** The target or listen URL names a pooler. The polling warning then names `listen`. */
  readonly pooled: boolean;
  readonly tls: ListenTls | undefined;
  readonly pool: DriverPool;
  readonly kind: PushKind | undefined;
  socket: ListenSocket | undefined;
  /** The socket being opened, and every socket still closing: `close()` waits for both. */
  opening: Promise<unknown> | undefined;
  gone: Promise<void>;
  /** The pending reconnect. */
  retry: ReturnType<typeof setTimeout> | undefined;
  mode: "push" | "poll";
  readonly channels: Map<string, Set<(payload: string) => void>>;
  readonly subs: Set<Registration>;
  heart: ReturnType<typeof setInterval> | undefined;
  connecting: Promise<Proof> | undefined;
  attempt: number;
  generation: number;
  closed: boolean;
  proof: Proof | undefined;
  /** Wakes delivered to a live subscription. A flight records the value it started at. */
  epoch: number;
};

type Registration = {
  readonly channel: string;
  readonly token: string | undefined;
  /** The subscription's one wake. Every channel of a live read calls the same function. */
  readonly wake: () => void;
  /** A run with no wake counted: the listen connection came back. */
  readonly kick: () => void;
  on: boolean;
};

const hubs = new Map<string, Hub>();

/** Thrown in place of a handler once `close()` has stopped waiting for one. It goes nowhere. */
const UNDELIVERED = new Error("close() stopped delivery.");

type Flight = {
  readonly epoch: number;
  /** Where the database was before this read began. A run that joins it records this. */
  readonly position: string | undefined;
  readonly pending: Promise<unknown>;
};

const flights = new Map<string, Flight>();
const poolIds = new WeakMap<DriverPool, number>();
let poolSeq = 1;
let warned = false;

/**
 * Starts a table watch or a channel listener.
 *
 * `table` is the model name. Absent, `args` is a channel: `listen(db, channel,
 * options, handler)` from `okmodel/pg/listen` calls it that way. The handle
 * is synchronous. The first run and the delivery self-test happen in the
 * background. `run()` awaits them.
 *
 * @param session - The client the caller used, including its scope
 * @param table - Table name, or `undefined` for `listen(db, channel, ...)`
 * @param args - The arguments the method received
 * @returns The subscription
 */
export function startWatch(
  session: Session,
  table: string | undefined,
  args: readonly unknown[],
): WatchSubscription {
  // Decided at the call: a watch started once `close()` has begun is refused on `run()`, like any call on a closed client.
  if (session.closing.early) {
    return {
      run: () => closedRefusal(session),
      stop: () => Promise.resolve(),
    } as never;
  }
  const parsed = table === undefined ? parseChannel(args) : parseTable(args);
  assertReady(session, table, parsed);
  return openSubscription(session, table, parsed);
}

/**
 * Refuses a named watch on a table with no feed, and a live query with no limit.
 *
 * Both used to surface only on `onError`, and a caller that never awaited `run()` saw nothing.
 * They throw at the call. See decision:watch-argument-errors-throw-at-the-call.
 *
 * @param session - The client the caller used
 * @param table - Table name, or `undefined` for `listen`
 * @param parsed - The call, already checked for its shape
 */
function assertReady(session: Session, table: string | undefined, parsed: Parsed): void {
  if (parsed.feed !== undefined && table !== undefined) {
    const keep = session.schema.model[table]?.watch?.feed?.keep;
    if (keep === undefined) {
      throw new OkmError("OKM1121", `Table ${table} has no watch feed.`, {
        kind: "invalid",
        fix: {
          summary: 'Declare watch({ feed: { keep: "7d" } }) on the table before watch(name, ...).',
        },
      });
    }
    if (parseKeep(keep) === undefined) {
      throw new OkmError(
        "OKM1121",
        `Table ${table} watch.feed.keep must be a duration, for example "7d".`,
        {
          kind: "invalid",
          fix: { summary: 'Pass keep as "7d", "12h", or a positive number of milliseconds.' },
        },
      );
    }
  }
  if (parsed.live === undefined) return;
  const query = parsed.live.query;
  if (query.limit !== undefined || query.all !== undefined) return;
  if (session.l?.find !== undefined) return;
  throw new OkmError("OKM1101", "A live query needs a limit.", {
    fix: { summary: "Pass query: { where, limit }, or set limits.find on connect()." },
  });
}

/** OKM1805 for a watch or `until` made once `close()` has begun. The module loads only for this. */
function closedRefusal(session: Session): Promise<never> {
  return (closedClientModule ??= import("../contracts/closed-client.js")).then((mod) => {
    throw mod.closedClient(session.http === undefined ? undefined : { http: session.http });
  });
}

/**
 * Resolves with the first matching row, or rejects when `timeout` elapses.
 *
 * The read is a `find` on the same session. `limit` defaults to 1. A missing
 * row waits for a wake or for the one-second floor. The timeout is kind
 * `timeout`. An abort of `signal`, before or during the wait, is kind
 * `cancelled`. The listener is removed on every exit.
 *
 * @param session - The client the caller used
 * @param table - Table name
 * @param args - One object: `{ query, timeout, signal }`
 * @returns The first row
 */
export function tableUntil(
  session: Session,
  table: string,
  args: readonly unknown[],
): Promise<unknown> {
  if (session.closing.early) return closedRefusal(session);
  if (args.length !== 1) {
    invalidOption(
      "until() takes one object: { query, timeout, signal }.",
      'Write until({ query: { where: { id } }, timeout: "5s" }).',
    );
  }
  const given = args[0];
  if (!isRecord(given)) {
    invalidOption(
      "until() takes one object: { query, timeout, signal }.",
      'Write until({ query: { where: { id } }, timeout: "5s" }).',
    );
  }
  closedKeys("until()", given, ["query", "timeout", "signal"], "Find options go under query.");
  if (given.timeout === undefined) {
    invalidOption("until() needs timeout.", 'Pass timeout: "5s", or a number of milliseconds.');
  }
  const timeoutMs = requireDuration(given.timeout, "until()", "timeout");
  if (!(timeoutMs > 0)) {
    invalidOption("until() timeout must be above 0.", 'Pass timeout: "5s".');
  }
  const query = isRecord(given.query) ? given.query : undefined;
  if (query === undefined) {
    refuseValue(
      "until()",
      "the option `query`",
      given.query,
      "Pass what find takes: { where, limit }.",
    );
  }
  const signal = given.signal instanceof AbortSignal ? given.signal : undefined;
  if (given.signal !== undefined && signal === undefined) {
    refuseValue("until()", "the option `signal`", given.signal, "Pass an AbortSignal.");
  }
  const limited = query.limit === undefined ? { ...query, limit: 1 } : query;
  const cancelled = (): OkmError =>
    new OkmError("cancelled", "watch until was aborted.", {
      kind: "cancelled",
    });
  if (signal?.aborted === true) return Promise.reject(cancelled());
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (run: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      void sub.stop();
      run();
    };
    const onAbort = (): void => finish(() => reject(cancelled()));
    const sub = openSubscription(session, table, {
      live: {
        query: limited,
        handler: (rows) => {
          if (Array.isArray(rows) && rows.length > 0) finish(() => resolve(rows[0]));
        },
      },
      wake: undefined,
      feed: undefined,
      channel: undefined,
      options: {
        maxLag: EVERY_MIN_MS,
        onError: (error) => finish(() => reject(error)),
      },
    });
    const timer = setTimeout(() => {
      finish(() =>
        reject(
          new OkmError("timeout", "watch until timed out.", {
            kind: "timeout",
          }),
        ),
      );
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Delivery self-test and notification-queue fraction for `okm doctor`.
 *
 * The text does not include the host. The socket is closed before this returns.
 *
 * @param pool - A pool that can run `pg_notify`
 * @param url - Direct URL, when the driver needs one
 * @returns Whether a private ping came back, why, and the queue fraction
 */
export async function explainDelivery(
  pool: DriverPool,
  url: string | undefined,
): Promise<{
  readonly ok: boolean;
  readonly reason: string;
  readonly queue: number | undefined;
}> {
  const queue = await readQueue(pool);
  const kind = pushKind(pool);
  if (kind === undefined) {
    return {
      ok: false,
      reason: "this driver does not keep a listen connection",
      queue,
    };
  }
  if (kind !== 3 && (url === undefined || url.length === 0)) {
    return { ok: false, reason: "no direct URL for listen", queue };
  }
  const channel = pingChannel();
  let socket: ListenSocket | undefined;
  try {
    let got = false;
    socket = await openSocket(
      kind,
      url,
      pool,
      (name) => {
        if (name === channel) got = true;
      },
      () => undefined,
      undefined,
    );
    await socket.listen(channel);
    await notify(pool, channel);
    const ok = await waitUntil(() => got, SELF_TEST_MS);
    return {
      ok,
      reason: ok ? "a private ping was delivered" : "the delivery self-test received nothing",
      queue,
    };
  } catch (error) {
    return { ok: false, reason: publicReason(error, url), queue };
  } finally {
    await socket?.close().catch(() => undefined);
  }
}

/**
 * The doctor line for a notification queue at or above half.
 *
 * @param usage - `pg_notification_queue_usage()`, when the read succeeded
 * @returns The warning, or `undefined` under one half
 */
export function queueWarning(usage: number | undefined): string | undefined {
  if (usage === undefined || !Number.isFinite(usage) || usage < 0.5) return undefined;
  return "OKM2212: pg_notification_queue_usage is at least half full.";
}

/** Async context for one subscription. Absent when the built-in cannot be read. */
type WatchLocal = {
  run<R>(store: object, fn: () => R): R;
  getStore(): object | undefined;
};

let watchLocal: WatchLocal | undefined;
let watchLocalKnown = false;

/**
 * Reads `AsyncLocalStorage` once, on the first watch.
 *
 * `process.getBuiltinModule` is synchronous where it exists (Node 22.3+, the
 * package floor is 22.18, plus Bun, Deno, and workerd with `nodejs_compat`).
 * There is no module specifier, so a browser bundle does not try to read
 * `node:async_hooks`. A missing method leaves `stop()` waiting for the handler.
 */
function ensureWatchLocal(): void {
  if (watchLocalKnown) return;
  watchLocalKnown = true;
  try {
    const loaded = (
      globalThis as {
        process?: {
          getBuiltinModule?: (id: string) => {
            AsyncLocalStorage?: new () => WatchLocal;
          };
        };
      }
    ).process?.getBuiltinModule?.("node:async_hooks");
    const Ctor = loaded?.AsyncLocalStorage;
    if (typeof Ctor === "function") watchLocal = new Ctor();
  } catch {
    // A throw leaves the outside wait in place.
  }
}

function openSubscription(
  session: Session,
  table: string | undefined,
  parsed: Parsed,
): WatchSubscription {
  const options = parsed.options;
  const everyMs =
    options.maxLag === undefined
      ? EVERY_DEFAULT_MS
      : requireDuration(options.maxLag, "watch()", "maxLag");
  if (everyMs < EVERY_MIN_MS) {
    invalidOption(
      "watch maxLag must be at least 1s and cannot be disabled.",
      'Pass maxLag: "30s", or a duration of 1s or more.',
    );
  }
  const throttleMs =
    options.throttle === undefined ? 0 : requireDuration(options.throttle, "watch()", "throttle");
  const counts: Counts = { runs: 0, errors: 0, wakes: 0, queries: 0, skips: 0 };
  // One capture per subscription, on every runtime. An error reaches `onError` from a timer or a
  // notification, where no caller frame is left, so it takes the frames of the line that opened it.
  const site = new Error();
  const model = table === undefined ? undefined : session.schema.model[table]?.watch;
  const wantsPush = parsed.channel !== undefined || model?.push !== false;
  const required = options.requirePush === true;
  let stopped = false;
  // `close()` gave up on a read of the library's own, so the run it is in ends without the handler.
  let abandoned = false;
  // The caller's handlers running now, and whether `close()` stopped waiting for one. A handler
  // that outlives the wait keeps running, and nothing is delivered after it.
  let handling = 0;
  let left = false;
  let running = false;
  let again = false;
  let last = 0;
  // The strongest trigger since the last run, and whether the caller asked with `run()`.
  let trigger = START;
  let asked = false;
  // Where the database was before the last completed run read it. `undefined` never skips.
  let seen: string | undefined;
  let done: string | undefined;
  // The shared-read key of a live read. The query does not change, so it is built once.
  let liveKey: string | undefined;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let releaseWait: (() => void) | undefined;
  let chain: Promise<void> = Promise.resolve();
  const registrations: Registration[] = [];
  // Tables of a live read that no push reaches. Filled once the statement is compiled.
  let polled: readonly string[] = [];
  // The error that ended the subscription. `run()` rejects with it.
  let fatal: unknown;
  const own = {};
  ensureWatchLocal();
  const token = tenantToken(session.scope, model?.tenant);
  // A table that is `notify: false` opens no hub up front. A live read opens one in `reach` when a
  // table it includes pushes.
  let hub = wantsPush ? hubFor(session, table === undefined ? "listen" : "watch") : undefined;

  const handled = async (run: () => unknown): Promise<void> => {
    // A feed batch stops here, so its cursor does not move past what was not delivered.
    if (left) throw UNDELIVERED;
    handling += 1;
    try {
      await run();
    } finally {
      handling -= 1;
    }
  };

  /**
   * Runs once. `position` is where the database was before the run, and it is kept when the run
   * completes. `quiet` is a floor run that nothing announced and nobody asked for.
   */
  const invoke = async (
    cause: WakeCause,
    position: string | undefined,
    quiet: boolean,
  ): Promise<void> => {
    seen = undefined;
    const body = async (): Promise<void> => {
      counts.runs += 1;
      try {
        if (parsed.live !== undefined && table !== undefined) {
          liveKey ??= flightKey(session, table, parsed.live.query);
          const flight = sharedRead(liveKey, hub?.epoch ?? 0, position, () => {
            counts.queries += 1;
            return runRead(session, table, parsed.live?.query ?? {});
          });
          const rows = await flight.pending;
          if (abandoned) return;
          const hash = sha256(keyOf(rows));
          if (hash !== done) {
            const { handler } = parsed.live;
            await handled(() => handler(rows));
            done = hash;
          }
          seen = flight.position;
          return;
        }
        if (parsed.feed !== undefined && table !== undefined) {
          counts.queries += 1;
          const { deliverFeed } = await (watchFeedModule ??= import("./watch-feed.js"));
          let ran = false;
          const completed = await deliverFeed({
            floor: quiet,
            session,
            table,
            call: countedCall(parsed.feed, (fn) => {
              ran = true;
              return handled(fn);
            }),
            ran: () => ran,
            owner: own,
            token,
            stopped: () => stopped,
            end: (reason) => {
              stampSite(reason, site);
              fatal = reason;
              void stop();
            },
          });
          if (completed) seen = position;
          return;
        }
        await handled(() => parsed.wake?.handler({ cause }));
        seen = position;
      } catch (error) {
        if (abandoned || error === UNDELIVERED) return;
        counts.errors += 1;
        stampSite(error, site);
        // A feed pass that ended the subscription itself still tells `onError`, once.
        const ending = error instanceof OkmError && error !== fatal;
        if (ending && (error.code === "OKM1101" || error.code === "OKM1121")) {
          fatal = error;
          void stop();
          return;
        }
        try {
          await Promise.resolve(options.onError?.(error));
        } catch {
          // A throwing onError stays on the subscription. It does not escape.
        }
      }
    };
    const local = watchLocal;
    if (local === undefined) {
      await body();
      return;
    }
    await local.run(own, body);
  };

  /** One trigger's run: the gate first, then the handler, unless a floor run finds nothing moved. */
  const step = async (): Promise<void> => {
    again = false;
    const position = await walPosition(innerPool(session.pool));
    if (stopped) return;
    // Read after the position: a trigger that arrived during that read is answered by this run.
    const strongest = trigger;
    const forced = asked;
    trigger = FLOOR;
    asked = false;
    again = false;
    const quiet = !forced && strongest === FLOOR;
    if (quiet && position !== undefined && position === seen) {
      counts.skips += 1;
      return;
    }
    last = Date.now();
    await invoke(CAUSES[strongest] as WakeCause, position, quiet);
  };

  const drain = (): Promise<void> => {
    if (stopped || running) return chain;
    running = true;
    // The run starts one microtask later. `chain` is this run by then, and the caller holds the
    // handle, so a `stop()` in the handler's first tick waits for the run it is in.
    chain = Promise.resolve()
      .then(async () => {
        while (!stopped) {
          await step();
          if (!again) return;
          // `stop()` ends this pause, so no timer outlives the subscription.
          if (throttleMs > 0 && !stopped) await pause(throttleMs);
        }
      })
      .finally(() => {
        running = false;
      });
    return chain;
  };

  /** A timer `stop()` can end early. */
  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      releaseWait = () => {
        releaseWait = undefined;
        clearTimeout(waiting);
        waiting = undefined;
        resolve();
      };
      waiting = setTimeout(releaseWait, ms);
    });

  const schedule = (): Promise<void> => {
    if (stopped) return chain;
    if (running) {
      again = true;
      return chain;
    }
    if (waiting !== undefined) return chain;
    const wait = last === 0 || throttleMs === 0 ? 0 : Math.max(0, throttleMs - (Date.now() - last));
    if (wait === 0) return drain();
    chain = pause(wait).then(drain);
    return chain;
  };

  const releaseLease = (): Promise<void> => {
    if (abandoned || parsed.feed === undefined || table === undefined) return Promise.resolve();
    return (watchFeedModule ??= import("./watch-feed.js")).then((mod) =>
      mod.releaseFeed(session, table, parsed.feed?.name ?? "", own),
    );
  };

  const stop = async (): Promise<void> => {
    const inside = watchLocal?.getStore() === own;
    if (!stopped) {
      stopped = true;
      releaseWait?.();
      clearInterval(timer);
      if (hub !== undefined) {
        for (const registration of registrations.splice(0)) forget(hub, registration);
      }
    }
    // The running handler is the chain. Waiting for it here never returns.
    // The pass that is running deletes the lease row when it ends, so a standby can take the name.
    if (inside) {
      await releaseLease();
      if (session.closing.early) await socketsClosed(session, hub);
      return;
    }
    const ended = chain.then(releaseLease);
    if (!session.closing.early) {
      await ended;
      return;
    }
    // `close()`: a read or the lease write on a dead connection never answers, and the pool that
    // ends it closes after this returns. A handler may be waiting on that same pool.
    const { CLOSE_GRACE_MS, settledWithin } = await (withinModule ??=
      import("../contracts/within.js"));
    const deadline = (session.closing.deadline ??= performance.now() + CLOSE_GRACE_MS);
    for (;;) {
      const rest = Math.max(0, deadline - performance.now());
      if (await settledWithin(ended, Math.min(1_000, rest))) {
        await ended;
        break;
      }
      if (handling === 0) {
        abandoned = true;
        break;
      }
      if (performance.now() >= deadline) {
        left = true;
        // No statement while the pass runs: it is marked to delete the lease row when it ends.
        await releaseLease();
        break;
      }
    }
    await socketsClosed(session, hub);
  };

  const raise = (cause: number): void => {
    trigger = Math.max(trigger, cause);
    void schedule();
  };

  // One wake per burst, whatever the number of channels: the notifications of one commit reach the
  // socket together, so the tables a commit touches count once and start one run.
  let waking = false;
  const wake = (): void => {
    if (waking) return;
    waking = true;
    queueMicrotask(() => {
      waking = false;
      counts.wakes += 1;
      raise(NOTIFY);
    });
  };
  const listenOn = (name: string, tokenOf: string | undefined): void => {
    if (hub === undefined || stopped) return;
    const registration: Registration = {
      channel: name,
      token: tokenOf,
      wake,
      kick: () => {
        raise(RECONNECT);
      },
      on: true,
    };
    registrations.push(registration);
    remember(hub, registration);
  };
  const ownChannel =
    parsed.channel ??
    (table === undefined ? undefined : watchChannel(session.schema.model[table]?.sql ?? table));
  if (ownChannel !== undefined) listenOn(ownChannel, token);

  // The other tables of a live read, from the statement it runs. They are registered before the
  // first read, so a change after that read is a wake, and the first read is not early.
  const reach = async (): Promise<void> => {
    if (parsed.live === undefined || table === undefined) return;
    let names: readonly string[];
    try {
      names = await liveTables(session, table, parsed.live.query);
    } catch {
      // The same read fails on the first run, where `onError` hears it.
      return;
    }
    const quiet: string[] = [];
    const pushing: { readonly channel: string; readonly token: string | undefined }[] = [];
    for (const name of names) {
      if (name === table) continue;
      const other = session.schema.model[name];
      if (other?.watch?.push !== true) {
        quiet.push(name);
        continue;
      }
      pushing.push({
        channel: watchChannel(other.sql),
        token: tenantToken(session.scope, other.watch.tenant),
      });
    }
    if (hub === undefined && pushing.length > 0 && !stopped) hub = hubFor(session, "watch");
    for (const item of pushing) listenOn(item.channel, item.token);
    // The own table is polled when it does not push, so `state` is "poll" while the hub is open.
    polled = wantsPush ? quiet : [table, ...quiet];
    if (quiet.length > 0 && hub !== undefined && !stopped) {
      console.warn(quietWarning(table, quiet, session, everyMs));
    }
  };

  const timer = setInterval(() => {
    raise(FLOOR);
  }, everyMs);

  let first: Promise<void> | undefined = (async () => {
    await reach();
    await schedule();
    if (hub === undefined) return;
    const proof = await (hub.connecting ??
      Promise.resolve(hub.proof ?? { ok: false, reason: "push was not opened" }));
    if (required && !proof.ok && !stopped) {
      await stop();
      throw new OkmError(
        "OKM1934",
        `watch push is required, and this URL cannot deliver notifications (${proof.reason}).`,
        { kind: "unavailable" },
      );
    }
  })();
  first.catch((error: unknown) => {
    stampSite(error, site);
    try {
      options.onError?.(error);
    } catch {
      // Same as a handler error: it stays here.
    }
  });

  options.signal?.addEventListener(
    "abort",
    () => {
      void stop();
    },
    { once: true },
  );

  const handle = {
    get state(): WatchState {
      if (stopped) return "stopped";
      if (hub?.mode === "push" && polled.length === 0) return "push";
      return "poll";
    },
    get stats(): WatchStats {
      return { ...counts };
    },
    run: async () => {
      const current = first;
      first = undefined;
      if (current === undefined) asked = true;
      await (current ?? schedule());
      if (fatal !== undefined) throw fatal;
    },
    stop,
    async [Symbol.asyncDispose]() {
      await stop();
    },
  };
  return handle;
}

/** `call` with each of the caller's functions counted while it runs, for `close()`. */
function countedCall(call: NamedCall, handled: (run: () => unknown) => Promise<void>): NamedCall {
  const counted = <F>(fn: F): F =>
    typeof fn !== "function"
      ? fn
      : (function (this: unknown, ...args: unknown[]) {
          return handled(() => Reflect.apply(fn, this, args));
        } as F);
  const rows = call.rows;
  return {
    ...call,
    fn: counted(call.fn),
    onResync: counted(call.onResync),
    rows:
      rows === undefined
        ? undefined
        : (Object.fromEntries(
            Object.entries(rows).map(([name, fn]) => [name, counted(fn as unknown)]),
          ) as NamedCall["rows"]),
  };
}

function hubFor(session: Session, noun: "watch" | "listen"): Hub {
  const pool = innerPool(session.pool);
  const kind = pushKind(pool);
  const tls = session.listenTls;
  const given = session.listenGiven === true;
  const key =
    kind === 3
      ? `pglite:${poolId(pool)}`
      : `${String(kind ?? 0)}:${given ? "given" : ""}:${session.listenUrl ?? ""}:${tlsMark(tls)}`;
  const found = hubs.get(key);
  if (found !== undefined && !found.closed) return found;
  // Once per hub. An explicit `listen` is opened as written.
  const written = tls?.url ?? session.listenUrl;
  const rewritten = given || written === undefined ? undefined : sessionUrlFor(written);
  const hub: Hub = {
    key,
    noun,
    url: rewritten ?? written,
    derived: rewritten === undefined ? undefined : sessionUrlFor(session.listenUrl ?? ""),
    pooled: poolerUrlSignal(session.targetUrl ?? session.listenUrl ?? "") !== undefined,
    tls,
    pool,
    kind,
    socket: undefined,
    opening: undefined,
    gone: Promise.resolve(),
    retry: undefined,
    mode: "poll",
    channels: new Map(),
    subs: new Set(),
    heart: undefined,
    connecting: undefined,
    attempt: 0,
    generation: 0,
    closed: false,
    proof: undefined,
    epoch: 0,
  };
  hubs.set(key, hub);
  hub.connecting = connectHub(hub);
  return hub;
}

async function connectHub(hub: Hub): Promise<Proof> {
  const generation = hub.generation;
  if (
    hub.kind === undefined ||
    (hub.kind !== 3 && (hub.url === undefined || hub.url.length === 0))
  ) {
    const reason =
      hub.kind === undefined
        ? "this driver does not keep a listen connection"
        : "no direct URL for listen";
    hub.proof = { ok: false, reason };
    hub.mode = "poll";
    warnOnce(hub.noun, reason);
    return hub.proof;
  }
  const reconnecting = hub.attempt > 0 || hub.generation > 0;
  // Every await below can span a teardown or a lost socket. The attempt then closes
  // the socket it opened and says nothing: no warning, no heartbeat, no reconnect.
  const stale = (): boolean => hub.closed || hub.generation !== generation;
  let socket: ListenSocket | undefined;
  try {
    const opening = openSocket(
      hub.kind,
      hub.url,
      hub.pool,
      (channel, payload) => {
        deliver(hub, channel, payload);
      },
      () => {
        if (hub.generation !== generation) return;
        lose(hub, "the listen connection closed");
      },
      hub.tls,
    );
    hub.opening = opening.catch(() => undefined);
    socket = await opening;
    if (stale()) return await abandon(hub, socket);
    hub.socket = socket;
    for (const channel of hub.channels.keys()) {
      await socket.listen(channel);
      if (stale()) return await abandon(hub, socket);
    }
    const proof = await prove(hub, socket);
    if (stale()) return await abandon(hub, socket, proof);
    hub.proof = proof;
    hub.mode = proof.ok ? "push" : "poll";
    if (!proof.ok) warnOnce(hub.noun, proof.reason, listenFix(hub, true));
    else hub.attempt = 0;
    armHeart(hub);
    if (proof.ok && reconnecting) kickAll(hub);
    return proof;
  } catch (error) {
    if (hub.closed) return await abandon(hub, socket);
    const reason = publicReason(error, hub.url);
    hub.proof = { ok: false, reason };
    hub.mode = "poll";
    warnOnce(hub.noun, reason, listenFix(hub, false));
    await shut(hub, socket);
    hub.socket = undefined;
    if (!listenRefused(error)) scheduleReconnect(hub);
    return hub.proof;
  }
}

/** Closes the socket a connect attempt opened. The hub keeps what it knew. */
async function abandon(
  hub: Hub,
  socket: ListenSocket | undefined,
  found: Proof | undefined = hub.proof,
): Promise<Proof> {
  await shut(hub, socket);
  return found ?? { ok: false, reason: "the listen connection closed" };
}

async function prove(hub: Hub, socket: ListenSocket): Promise<Proof> {
  const channel = pingChannel();
  let got = false;
  const previous = hub.channels.get(channel);
  hub.channels.set(
    channel,
    new Set([
      (payload) => {
        void payload;
        got = true;
      },
    ]),
  );
  try {
    await socket.listen(channel);
    await notify(hub.pool, channel);
    const ok = await waitUntil(() => got, SELF_TEST_MS);
    return {
      ok,
      reason: ok ? "a private ping was delivered" : "the delivery self-test received nothing",
    };
  } finally {
    if (previous === undefined) hub.channels.delete(channel);
    else hub.channels.set(channel, previous);
    await withTimeout(socket.unlisten(channel), HEARTBEAT_TIMEOUT_MS).catch(() => undefined);
  }
}

function deliver(hub: Hub, channel: string, payload: string): void {
  const listeners = hub.channels.get(channel);
  if (listeners === undefined) return;
  if (wakesSubscription(hub, channel, payload)) hub.epoch += 1;
  for (const listener of listeners) listener(payload);
}

function wakesSubscription(hub: Hub, channel: string, payload: string): boolean {
  for (const registration of hub.subs) {
    if (!registration.on || registration.channel !== channel) continue;
    if (relevant(payload, registration.token)) return true;
  }
  return false;
}

function remember(hub: Hub, registration: Registration): void {
  hub.subs.add(registration);
  let listeners = hub.channels.get(registration.channel);
  if (listeners === undefined) {
    listeners = new Set();
    hub.channels.set(registration.channel, listeners);
    const socket = hub.socket;
    if (socket !== undefined) void socket.listen(registration.channel).catch(() => undefined);
  }
  listeners.add((payload) => {
    if (!registration.on || !relevant(payload, registration.token)) return;
    registration.wake();
  });
}

function forget(hub: Hub, registration: Registration): void {
  registration.on = false;
  hub.subs.delete(registration);
  const still = [...hub.subs].some((item) => item.channel === registration.channel);
  if (!still) {
    hub.channels.delete(registration.channel);
    const socket = hub.socket;
    if (socket !== undefined) {
      void withTimeout(socket.unlisten(registration.channel), 1_000).catch(() => undefined);
    }
  }
  if (hub.subs.size > 0) return;
  hub.closed = true;
  hubs.delete(hub.key);
  if (hub.heart !== undefined) clearInterval(hub.heart);
  clearTimeout(hub.retry);
  const socket = hub.socket;
  hub.socket = undefined;
  void shut(hub, socket);
}

/** Closes a socket of the hub, and keeps the close where `close()` can wait for it. */
function shut(hub: Hub, socket: ListenSocket | undefined): Promise<void> {
  const closing = socket?.close().catch(() => undefined);
  hub.gone = Promise.all([hub.gone, closing]).then(() => undefined);
  return hub.gone;
}

/**
 * Waits, for `close()`, until the listen socket of a hub with no subscription left has closed.
 *
 * Each driver ends a dead socket after about a second, and a connect in flight has its own
 * timeout. The bound covers one that settles neither way.
 */
async function socketsClosed(session: Session, hub: Hub | undefined): Promise<void> {
  if (hub?.closed !== true) return;
  const { settledWithin } = await (withinModule ??= import("../contracts/within.js"));
  const down = Promise.resolve(hub.opening).then(() => hub.gone);
  await settledWithin(down, Math.max(2_000, (session.closing.deadline ?? 0) - performance.now()));
}

function lose(hub: Hub, reason: string): void {
  if (hub.closed) return;
  hub.mode = "poll";
  hub.generation += 1;
  warnOnce(hub.noun, reason);
  if (hub.heart !== undefined) clearInterval(hub.heart);
  hub.heart = undefined;
  const socket = hub.socket;
  hub.socket = undefined;
  void shut(hub, socket);
  scheduleReconnect(hub);
}

function scheduleReconnect(hub: Hub): void {
  const wait = Math.min(5_000, 200 * 2 ** hub.attempt) + Math.floor(Math.random() * 100);
  hub.attempt += 1;
  hub.retry = setTimeout(() => {
    if (hub.closed) return;
    hub.connecting = connectHub(hub);
  }, wait);
}

function armHeart(hub: Hub): void {
  if (hub.closed) return;
  if (hub.heart !== undefined) clearInterval(hub.heart);
  const generation = hub.generation;
  hub.heart = setInterval(() => {
    const socket = hub.socket;
    if (socket === undefined || hub.generation !== generation) return;
    void socket.ping(HEARTBEAT_TIMEOUT_MS).catch(() => {
      if (hub.generation === generation) lose(hub, "the listen heartbeat timed out");
    });
  }, HEARTBEAT_MS);
}

function kickAll(hub: Hub): void {
  hub.epoch += 1;
  for (const registration of hub.subs) registration.kick();
}

async function openSocket(
  kind: PushKind,
  url: string | undefined,
  pool: DriverPool,
  onNotify: (channel: string, payload: string) => void,
  onLost: (error: unknown) => void,
  tls?: ListenTls,
): Promise<ListenSocket> {
  if (kind === 3) return openPglite(pool, onNotify);
  if (url === undefined) throw new Error("no direct URL for listen");
  const mapped = await mapListen(kind, url, tls);
  return openRegisteredListen(kind, mapped.url, onNotify, onLost, mapped.tls);
}

/**
 * Parses a listen URL when it still carries a query or an unmapped `ssl`.
 *
 * A wire URL and a native `ssl` are left as they are. The parser loads only for the first case.
 */
async function mapListen(
  kind: number,
  url: string,
  tls: ListenTls | undefined,
): Promise<{ readonly url: string; readonly tls: ListenTls | undefined }> {
  const raw = tls?.ssl;
  const unmapped = typeof raw === "object" && raw !== null && ("~ssl" in raw || "mode" in raw);
  if (!unmapped && !url.includes("?") && !url.includes(",")) return { url, tls };
  const driver = kind === 1 ? "postgres" : kind === 2 ? "pg" : kind === 4 ? "bun" : undefined;
  if (driver === undefined) return { url, tls };
  const mod = await loadConnectionUrl();
  const prepared = mod.prepareConnection(
    url,
    driver,
    unmapped ? (raw as SslOption) : undefined,
    undefined,
  );
  if (prepared.ssl === undefined && prepared.channelBinding === undefined) {
    return { url: prepared.wire, tls: undefined };
  }
  return {
    url: prepared.wire,
    tls: {
      ...(prepared.ssl !== undefined ? { ssl: prepared.ssl } : {}),
      ...(prepared.channelBinding !== undefined ? { channelBinding: prepared.channelBinding } : {}),
    },
  };
}

/** Distinguishes two listen sockets that share a URL and differ in TLS. */
function tlsMark(tls: ListenTls | undefined): string {
  if (tls === undefined) return "";
  const ssl = tls.ssl;
  if (typeof ssl === "string" || typeof ssl === "boolean")
    return `${tls.channelBinding ?? ""}:${String(ssl)}`;
  if (typeof ssl === "object" && ssl !== null) {
    const record = ssl as Record<string, unknown>;
    const ca = record.ca;
    const size = typeof ca === "string" ? ca.length : ca instanceof Uint8Array ? ca.byteLength : 0;
    return `${tls.channelBinding ?? ""}:${record.rejectUnauthorized === false ? "open" : "check"}:${String(size)}`;
  }
  return tls.channelBinding ?? "";
}

function openPglite(
  pool: DriverPool,
  onNotify: (channel: string, payload: string) => void,
): ListenSocket {
  const stops = new Map<string, () => Promise<void>>();
  return {
    async listen(channel) {
      if (stops.has(channel) || pool.listen === undefined) return;
      const stop = await pool.listen(channel, (payload) => onNotify(channel, payload));
      stops.set(channel, stop);
    },
    async unlisten(channel) {
      await pool.execute(`UNLISTEN ${quoteChannel(channel)}`, []);
    },
    async ping(timeoutMs) {
      await withTimeout(
        pool.execute("select 1", []).then(() => undefined),
        timeoutMs,
      );
    },
    async close() {
      const pending = [...stops.values()];
      stops.clear();
      for (const stop of pending) await stop().catch(() => undefined);
    },
  };
}

function relevant(payload: string, token: string | undefined): boolean {
  if (token === undefined || payload.length === 0) return true;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (!Array.isArray(parsed)) return true;
    return parsed.some((item) => String(item) === token);
  } catch {
    return true;
  }
}

function tenantToken(
  scope: CallScope | undefined,
  fields: readonly string[] | undefined,
): string | undefined {
  if (scope === undefined || fields === undefined || fields.length === 0 || "unscoped" in scope) {
    return undefined;
  }
  if (fields.length === 1) return scope.value;
  const values = scope.values ?? {};
  return fields
    .map((field, index) => values[field] ?? (index === 0 ? scope.value : ""))
    .join("\u001f");
}

/**
 * `listen(db, channel, handler)` or `listen(db, channel, options, handler)`.
 *
 * The handler is last. The old `listen(db, channel, handler, options)` is OKM1120.
 */
function parseChannel(args: readonly unknown[]): Parsed {
  const channel = args[0];
  const rest = args.slice(1);
  if (typeof channel !== "string") {
    shapeError(
      "watch() needs a channel name.",
      'Pass the channel as a string, such as listen(db, "jobs", handler).',
    );
  }
  assertChannel(channel);
  if (rest.length > 2 || (typeof rest[0] === "function" && rest.length > 1)) {
    invalidOption(
      "listen() takes (db, channel, handler) or (db, channel, options, handler): the handler is last.",
      'Write listen(db, "jobs", { maxLag: "30s" }, () => poll()).',
    );
  }
  const handler = rest[rest.length - 1];
  if (typeof handler !== "function") {
    shapeError(
      "watch() needs a function.",
      "Pass the handler last: listen(db, channel, () => poll()).",
    );
  }
  return {
    live: undefined,
    wake: { handler: handler as (wake: WatchWake) => unknown },
    feed: undefined,
    channel,
    options: rest.length === 2 ? readOptions(rest[0], [], "listen()") : {},
  };
}

/**
 * A table watch. The first argument says which form it is, and nothing else does.
 *
 * A string is a named subscription. A function is a wake. An object is the options, then the
 * handler: with the key `query` it is a live query, without it a wake. The handler is always last.
 */
function parseTable(args: readonly unknown[]): Parsed {
  const first = args[0];
  if (typeof first === "string") return parseNamed(first, args.slice(1));
  if (typeof first === "function") {
    if (args.length > 1) badForm("watch(handler, options)");
    return wakeOf(first as Wake["handler"], {});
  }
  if (!isRecord(first)) {
    badForm("watch(value, ...)");
  }
  if ("feed" in first) {
    invalidOption(
      "watch({ feed: ... }) is not a form any more: the name is the first argument.",
      'Pass the name first: watch("search", options, handler).',
    );
  }
  const handler = args[1];
  if (args.length === 3 && isRecord(handler) && typeof args[2] === "function") {
    badForm("watch(query, options, handler)");
  }
  if (args.length !== 2 || typeof handler !== "function") {
    badForm("watch(options, ...) without one handler last");
  }
  const { query, ...options } = readOptions(
    first,
    ["query"],
    "watch()",
    FIND_NOTE,
  ) as WatchOptions & {
    readonly query?: unknown;
  };
  if (!("query" in first)) return wakeOf(handler as Wake["handler"], options);
  if (!isRecord(query)) {
    refuseValue("watch()", "the option `query`", query, "Pass what find takes: { where, limit }.");
  }
  return {
    live: { query, handler: handler as (rows: unknown) => unknown },
    wake: undefined,
    feed: undefined,
    channel: undefined,
    options,
  };
}

/** The one refusal for a call shape that is not a form: it names the forms and shows the call. */
function badForm(form: string): never {
  invalidOption(
    `${form} is not a form: watch takes (handler), (options, handler), or (name, ...), and the handler is last.`,
    'Write watch({ maxLag: "30s" }, handler) or watch({ query: { where }, maxLag: "30s" }, (rows) => render(rows)).',
  );
}

function wakeOf(handler: Wake["handler"], options: WatchOptions): Parsed {
  return { live: undefined, wake: { handler }, feed: undefined, channel: undefined, options };
}

function readOptions(
  value: unknown,
  extra: readonly string[] = [],
  where = "watch()",
  note?: string,
): WatchOptions {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    shapeError(
      `${where} options must be an object.`,
      'Pass { maxLag: "30s" }, or leave the options out.',
    );
  }
  closedKeys(
    where,
    value,
    [...OPTION_KEYS, ...extra],
    `${note ?? ""} push on a subscription is requirePush: true. The table setup uses notify: false.`.trim(),
    RENAMED,
  );
  if (value.requirePush !== undefined && value.requirePush !== true) {
    refuseValue(
      where,
      "the option `requirePush`",
      value.requirePush,
      "Pass requirePush: true, or omit it to poll when notifications are missing.",
    );
  }
  if (value.signal !== undefined && !(value.signal instanceof AbortSignal)) {
    refuseValue(where, "the option `signal`", value.signal, "Pass an AbortSignal.");
  }
  if (value.onError !== undefined && typeof value.onError !== "function") {
    refuseValue(
      where,
      "the option `onError`",
      value.onError,
      "Pass a function: (error) => log(error).",
    );
  }
  return value as WatchOptions;
}

/**
 * A named subscription: `watch(name, handler)` or `watch(name, options, handler)`.
 *
 * The last argument is the handler, a function or an object of per-row handlers. The name is the
 * cursor, per table. Every refusal is OKM1120 with a fix, and none reaches the database.
 */
function parseNamed(name: string, rest: readonly unknown[]): Parsed {
  if (name.length === 0 || name.includes("\u0000") || utf8Size(name) > 63) {
    invalidOption(
      "A watch name must be 1 to 63 bytes.",
      'Pass a short name first: watch("search", ...).',
    );
  }
  if (rest.length < 1 || rest.length > 2) {
    invalidOption(
      "watch(name, ...) takes a handler, or options and a handler.",
      'Write watch("search", handler) or watch("search", options, handler).',
    );
  }
  const handler = rest[rest.length - 1];
  const given = rest.length === 2 ? rest[0] : undefined;
  if (given !== undefined && !isRecord(given)) {
    invalidOption(
      "watch() options must be an object.",
      "Options go in the middle: watch(name, options, handler).",
    );
  }
  const rows = isRecord(handler) ? rowHandlers(handler) : undefined;
  if (rows === undefined && typeof handler !== "function") {
    invalidOption(
      "watch(name, ...) needs a function or an object of handlers last.",
      "Pass a function (changes, { read }) or { insert, update, upsert, delete, truncate }.",
    );
  }
  const options = given ?? {};
  if (rows !== undefined && "ops" in options) {
    refuseOption(
      "watch()",
      "ops",
      [...OPTION_KEYS, ...NAMED_KEYS],
      "ops comes from the handler keys.",
    );
  }
  readOptions(options, rows === undefined ? [...NAMED_KEYS, "ops"] : NAMED_KEYS);
  const onResync = options.onResync;
  if (
    onResync !== undefined &&
    readTag(onResync, "~resync", ["restart"] as const) !== "restart" &&
    typeof onResync !== "function"
  ) {
    refuseValue(
      "watch()",
      "the option `onResync`",
      onResync,
      'Pass Resync.restart from "okmodel/pg/watch", or a function.',
    );
  }
  const from = options.from === undefined ? "now" : fromOf(options.from);
  if (from === undefined) {
    refuseValue(
      "watch()",
      "the option `from`",
      options.from,
      "Pass From.now, From.start, or From.snapshot from okmodel/pg/watch.",
    );
  }
  if (options.transaction !== undefined && typeof options.transaction !== "boolean") {
    refuseValue("watch()", "the option `transaction`", options.transaction, "Pass true or false.");
  }
  if (options.truncate !== undefined && options.truncate !== false) {
    refuseValue(
      "watch()",
      "the option `truncate`",
      options.truncate,
      "Pass false to ignore a truncate, and put a truncate handler last.",
    );
  }
  if (options.where !== undefined && !isRecord(options.where)) {
    refuseValue("watch()", "the option `where`", options.where, "Pass a where, as find takes.");
  }
  const select = options.select;
  if (
    select !== undefined &&
    !(Array.isArray(select) && select.every((item) => typeof item === "string"))
  ) {
    refuseValue("watch()", "the option `select`", select, "Pass a list of field names.");
  }
  const ignoreTruncate = options.truncate === false;
  if (ignoreTruncate && rows?.truncate !== undefined) {
    invalidOption(
      "watch() has a truncate handler and truncate: false.",
      "Keep the handler, or pass truncate: false and drop it.",
    );
  }
  const ops =
    rows === undefined
      ? functionOps(options.ops, ignoreTruncate)
      : rowOps(rows, options.where !== undefined, ignoreTruncate);
  const call: NamedCall = {
    name,
    from,
    where: options.where,
    select: select as readonly string[] | undefined,
    transactional: options.transaction === true,
    onResync: onResync as NamedCall["onResync"],
    ops,
    ignoreTruncate,
    fn: rows === undefined ? (handler as FeedFn) : undefined,
    rows,
  };
  return {
    live: undefined,
    wake: undefined,
    feed: call,
    channel: undefined,
    options: options as WatchOptions,
  };
}

/** Checks a handler object: known keys, functions, at least one, and no `upsert` with `insert` or `update`. */
function rowHandlers(value: Record<string, unknown>): RowHandlers {
  const keys = Object.keys(value);
  for (const key of keys) {
    if (HANDLER_KEYS.includes(key) && typeof value[key] === "function") continue;
    if (NAMED_KEYS.includes(key) || OPTION_KEYS.includes(key) || key === "ops") {
      invalidOption(
        `watch() got the option \`${key}\` where the handlers go.`,
        "Options go in the middle: watch(name, options, handlers).",
      );
    }
    if (!HANDLER_KEYS.includes(key)) refuseOption("watch() handlers", key, HANDLER_KEYS);
    invalidOption(
      `watch() handler \`${key}\` must be a function.`,
      "Pass a function for each handler key.",
    );
  }
  if (keys.length === 0) {
    invalidOption(
      "watch() needs at least one handler.",
      "Pass one of insert, update, upsert, delete, truncate.",
    );
  }
  if (value.upsert !== undefined && (value.insert !== undefined || value.update !== undefined)) {
    invalidOption(
      "watch() upsert cannot be combined with insert or update.",
      "Use upsert alone, or insert and update.",
    );
  }
  return value as RowHandlers;
}

/** The ops a handler object reads. A `delete` under `where` also reads updates: a row can leave the set. */
function rowOps(rows: RowHandlers, member: boolean, ignoreTruncate: boolean): ReadonlySet<Op> {
  const ops = new Set<Op>();
  if (rows.insert !== undefined || rows.upsert !== undefined) ops.add("insert");
  if (
    rows.update !== undefined ||
    rows.upsert !== undefined ||
    (member && rows.delete !== undefined)
  ) {
    ops.add("update");
  }
  if (rows.delete !== undefined) ops.add("delete");
  // A truncate is read even with no handler, so that it is refused and not skipped without a word.
  if (!ignoreTruncate) ops.add("truncate");
  return ops;
}

/** The ops a function sees: its own list, or all four, less `truncate` under `truncate: false`. */
function functionOps(value: unknown, ignoreTruncate: boolean): ReadonlySet<Op> {
  if (value === undefined)
    return new Set(ignoreTruncate ? OPS.filter((op) => op !== "truncate") : OPS);
  if (!Array.isArray(value) || value.length === 0 || value.some((op) => !OPS.includes(op as Op))) {
    invalidOption(
      "watch() ops must be a list of insert, update, delete, or truncate.",
      'Pass ops: ["insert", "update"], or leave ops out for every change.',
    );
  }
  if (ignoreTruncate && value.includes("truncate")) {
    invalidOption("watch() ops names truncate and truncate is false.", "Drop one of them.");
  }
  return new Set(value as Op[]);
}

function assertChannel(channel: string): void {
  if (channel.length === 0 || utf8Size(channel) > 63) {
    shapeError(
      "A watch channel must be 1 to 63 bytes.",
      "Use a channel name of 1 to 63 bytes, such as jobs.",
    );
  }
}

function flightKey(session: Session, table: string, query: Record<string, unknown>): string {
  const scope = session.scope;
  const scopeText =
    scope === undefined
      ? ""
      : "unscoped" in scope
        ? `u:${scope.unscoped}`
        : `t:${scope.value}:${keyOf(scope.values ?? {})}`;
  return `${session.cid}\u0000${table}\u0000${scopeText}\u0000${keyOf(session.settings ?? [])}\u0000${keyOf(query)}`;
}

function sharedRead(
  key: string,
  epoch: number,
  position: string | undefined,
  load: () => Promise<unknown>,
): Flight {
  const existing = flights.get(key);
  if (existing !== undefined && existing.epoch === epoch) return existing;
  let flight: Flight | undefined;
  const pending = load().finally(() => {
    if (flight !== undefined && flights.get(key) === flight) flights.delete(key);
  });
  flight = { epoch, position, pending };
  flights.set(key, flight);
  return flight;
}

function pushKind(pool: DriverPool): PushKind | undefined {
  let current: unknown = pool;
  const inner = Symbol.for("okmodel.pool.inner");
  while (current !== undefined && typeof current === "object" && current !== null) {
    const record = current as Record<symbol, unknown> & DriverPool;
    const kind = record[PUSH_DRIVER];
    if (kind === 1 || kind === 2 || kind === 3 || kind === 4) return kind;
    current = record[inner];
  }
  return undefined;
}

function innerPool(pool: DriverPool): DriverPool {
  const inner = Symbol.for("okmodel.pool.inner");
  let current = pool;
  for (;;) {
    const next = (current as unknown as Record<symbol, unknown>)[inner];
    if (next === undefined) return current;
    current = next as DriverPool;
  }
}

function poolId(pool: DriverPool): number {
  const found = poolIds.get(pool);
  if (found !== undefined) return found;
  const id = poolSeq;
  poolSeq += 1;
  poolIds.set(pool, id);
  return id;
}

async function notify(pool: DriverPool, channel: string): Promise<void> {
  // A topology must send it to the primary: a standby refuses it (25006), and the retry would raise the watermark.
  await pool.execute("select pg_notify($1, '')", [channel], { route: "primary" });
}

async function readQueue(pool: DriverPool): Promise<number | undefined> {
  try {
    const result: ExecuteResult = await pool.execute("select pg_notification_queue_usage()");
    const value = result.rows[0]?.[0];
    const usage =
      typeof value === "number" ? value : typeof value === "string" ? Number(value) : undefined;
    return usage !== undefined && Number.isFinite(usage) ? usage : undefined;
  } catch {
    return undefined;
  }
}

function listenRefused(error: unknown): boolean {
  const text = error instanceof Error ? error.message.toLowerCase() : "";
  return text.includes("listen") || text.includes("pooling");
}

/**
 * Compiles a live read and names the tables it reads.
 *
 * `.sql()` goes through the plan cache the read itself uses, with scope, policies, and limits
 * applied, and sends nothing to the database.
 *
 * @param session - The client the caller used
 * @param table - The read's table
 * @param query - The `find` options of the live read
 * @returns Model names, the read's own table first
 */
async function liveTables(
  session: Session,
  table: string,
  query: Record<string, unknown>,
): Promise<readonly string[]> {
  const handle = runRead(session, table, query) as unknown as {
    sql(): { text: string } | Promise<{ text: string }>;
  };
  return statementTables(session.schema, table, (await handle.sql()).text);
}

/** One warning for one subscription: which tables only the lag pass sees, and the fix. */
function quietWarning(
  table: string,
  quiet: readonly string[],
  session: Session,
  everyMs: number,
): string {
  const named = quiet.map((name) => {
    const declared = session.schema.model[name]?.watch;
    return declared === undefined
      ? `${name} (declare watch: watch())`
      : `${name} (use watch: watch() without notify: false)`;
  });
  return `okmodel: the live read on ${table} also reads ${named.join(", ")}, which has no push. A change there waits for maxLag (${String(everyMs)} ms), and state is "poll".`;
}

/**
 * What the polling warning says to do when a pooler is the likely cause.
 *
 * Empty for another failure, such as a server that refused the connection.
 * `silent` is a listen connection that opened and heard nothing back.
 */
function listenFix(hub: Hub, silent: boolean): string {
  if (hub.derived !== undefined) {
    return ` Tried listen: "${withoutPassword(hub.derived)}", derived from the pooler URL. Pass connect({ listen }) a session URL that delivers.`;
  }
  return silent || hub.pooled ? ' Pass connect({ listen: "<session URL>" }).' : "";
}

/** The URL with `***` for the password. */
function withoutPassword(url: string): string {
  const parsed = new URL(url);
  if (parsed.password.length > 0) parsed.password = "***";
  return parsed.href;
}

function warnOnce(noun: Hub["noun"], reason: string, fix = ""): void {
  if (warned) return;
  warned = true;
  console.warn(`okmodel: ${noun} is polling (${reason}).${fix}`);
}

function publicReason(error: unknown, url: string | undefined): string {
  // The host and port stay out of a warning.
  const clause = connectionClause(error, false);
  if (clause !== undefined) return clause;
  let text = error instanceof Error ? error.message : "the connection failed";
  if (text.length === 0) text = "the connection failed";
  if (url !== undefined) {
    try {
      const parsed = new URL(url);
      if (parsed.hostname.length > 0) text = text.split(parsed.hostname).join("the database host");
      if (parsed.port.length > 0) text = text.split(`:${parsed.port}`).join("");
    } catch {
      // The URL is only used to strip itself from the message.
    }
  }
  return text.replace(/\d{1,3}(?:\.\d{1,3}){3}/g, "the database host");
}

function pingChannel(): string {
  return `okm_p_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

function utf8Size(value: string): number {
  return new TextEncoder().encode(value).length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shapeError(message: string, fix: string): never {
  throw new OkmError("OKM1121", message, { kind: "invalid", fix: { summary: fix } });
}

function waitUntil(ready: () => boolean, timeoutMs: number): Promise<boolean> {
  if (ready()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      clearInterval(pulse);
      resolve(ready());
    }, timeoutMs);
    const pulse = setInterval(() => {
      if (!ready()) return;
      clearTimeout(timer);
      clearInterval(pulse);
      resolve(true);
    }, 20);
  });
}
