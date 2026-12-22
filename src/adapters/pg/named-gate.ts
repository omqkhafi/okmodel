/**
 * What every adapter shares when `prepared: named()` is on: which statements may be named, what
 * to do when a pooler refuses a name, and what `db.statements()` reports.
 *
 * One pool has one gate. It holds the shapes the pool has named (at most {@link SHAPES} of at
 * most {@link TEXT} characters, so a caller that builds statement text from data cannot grow the
 * server's prepared-statement memory), the breaker that turns naming off when a transaction-mode
 * pooler does not track statements, and the counters. Bun.sql routes its second client through
 * it ({@link createGate}'s `shape`, `blocked`, `pooler`). node-postgres, postgres.js, and Neon
 * send every statement that has parameters through {@link Gate.guard}.
 *
 * The module has no driver import. Every adapter loads it on the first named call, so the default
 * mode never imports it.
 *
 * `decision:named-statements-are-capped-and-fall-back-on-every-adapter`
 */

import type { StatementsReport } from "./bunsql-shared.js";

/** Statement shapes one pool names. A statement past this stays unnamed (`cap`). */
export const SHAPES = 512;
/**
 * Of those, the most that class raw and typed raw text may take. Raw text can be built from data,
 * so it must not be able to push typed calls to `cap`. A raw shape past this is `raw-cap`.
 */
export const RAW_SHAPES = 128;
/** Characters of statement text one named shape may have. A longer one stays unnamed (`oversize`). */
export const TEXT = 16_384;

const MINUTE = 60_000;

/** What a gate needs from the pool that owns it. */
export type GateConfig = {
  /** The driver in the warning, such as `node-postgres`. */
  readonly label: string;
  /** Runs when the breaker opens. Bun.sql closes its named client. */
  readonly onTrip?: () => void;
  /** Clock and jitter, replaced by a test. */
  readonly now?: () => number;
  readonly random?: () => number;
};

/** The bookkeeping of one pool's named statements. */
export type Gate = {
  /**
   * The shape stored under `key`, or a new one.
   *
   * A statement over {@link TEXT} characters is `oversize`. A new shape past {@link SHAPES} is
   * `cap`. `make` runs for a new shape inside both limits and may refuse it with a reason.
   *
   * @param key - The statement text, or the text with a marker
   * @param make - The shape, or the reason it stays unnamed
   * @returns The shape, or the reason the call stays unnamed
   */
  shape<S extends object>(key: string, make: () => S | string): S | string;
  /** Counts a call that stays unnamed for `reason`. Returns `undefined` so a router can return it. */
  skip(reason: string): undefined;
  /** The breaker is open or latched. */
  blocked(): boolean;
  /** Opens the breaker: 5 minutes, then 10, 20, 40, 60, with 20 percent jitter. The third trip in an hour latches. */
  trip(): void;
  /**
   * Answers a SQLSTATE a transaction-mode pooler produces.
   *
   * `42P05` (a name that already exists) opens the breaker and warns once. `26000` (a name the
   * server connection does not have) opens it at the second one inside a minute.
   *
   * @param state - SQLSTATE of the failed named call
   * @returns Whether the call may run again unnamed
   */
  pooler(state: string): boolean;
  /**
   * Turns naming off because the endpoint was seen to share server connections between clients.
   *
   * Warns once, then opens the breaker like {@link Gate.pooler} does.
   *
   * @param what - What was seen, for the warning
   */
  refuse(what: string): void;
  /** A named call was answered. Closes an expired breaker. */
  ran(): void;
  /** A named call failed and ran unnamed after all. */
  fell(): void;
  /**
   * Sends a statement named, and once unnamed when a pooler refuses the name.
   *
   * A statement with no parameter is never named and not counted: it is a simple query, and
   * the session's own `BEGIN`, `COMMIT`, and `RESET` are among them. A full gate, a statement
   * over {@link TEXT}, or an open breaker sends it unnamed and counts the reason. The server answers `42P05` at Parse and `26000` at Bind, so a refused statement has not run
   * and may run again. Inside a transaction the server has aborted it, the second attempt fails
   * with `25P02`, and the first error is thrown.
   *
   * @param text - Statement text
   * @param bound - The statement has parameters
   * @param send - Sends the statement under `name`, or unnamed when `name` is `undefined`
   * @returns The driver's answer
   */
  guard(
    text: string,
    bound: boolean,
    send: (name: string | undefined) => PromiseLike<unknown>,
  ): Promise<unknown>;
  report(): StatementsReport;
};

/**
 * Opens the gate of one pool. No socket opens and no name exists until a call is sent.
 *
 * Every name carries a random part, so two processes (or two pools) behind one transaction
 * pooler never build the same name for different text. `okm_` + 10 base 36 characters + `_` +
 * the shape's number is at most 18 characters, well under the 63 of `NAMEDATALEN`.
 *
 * @param config - The driver's name and the breaker hooks
 * @returns The gate
 */
export function createGate(config: GateConfig): Gate {
  const now = config.now ?? Date.now;
  const random = config.random ?? Math.random;
  const prefix = `okm_${randomPart()}_`;
  const shapes = new Map<string, object>();
  const because: Record<string, number> = {};
  const routed = { named: 0, unnamed: 0, fallback: 0 };
  const trips: number[] = [];
  const stale: number[] = [];
  let until = 0;
  let step = 0;
  let latched = false;
  let warned = false;

  const gate: Gate = {
    shape<S extends object>(key: string, make: () => S | string): S | string {
      const found = shapes.get(key);
      if (found !== undefined) return found as S;
      if (key.length > TEXT) return "oversize";
      if (shapes.size >= SHAPES) return "cap";
      const made = make();
      if (typeof made === "string") return made;
      shapes.set(key, made);
      return made;
    },
    skip(reason) {
      because[reason] = (because[reason] ?? 0) + 1;
      routed.unnamed += 1;
      return undefined;
    },
    blocked: () => latched || now() < until,
    trip() {
      const at = now();
      if (latched || at < until) return;
      while (trips.length > 0 && at - (trips[0] as number) >= 60 * MINUTE) trips.shift();
      trips.push(at);
      if (trips.length >= 3) latched = true;
      until = at + Math.min(5 * MINUTE * 2 ** step, 60 * MINUTE) * (0.8 + 0.4 * random());
      step += 1;
      config.onTrip?.();
    },
    pooler(state) {
      if (state === "42P05") {
        gate.refuse("a prepared statement that already exists (42P05)");
        return true;
      }
      if (state === "26000") {
        const at = now();
        while (stale.length > 0 && at - (stale[0] as number) >= MINUTE) stale.shift();
        stale.push(at);
        if (stale.length >= 2) {
          warn("a prepared statement that does not exist (26000)");
          gate.trip();
        }
        return true;
      }
      return false;
    },
    refuse(what) {
      warn(what);
      gate.trip();
    },
    ran() {
      routed.named += 1;
      if (until !== 0 && now() >= until) {
        until = 0;
        step = 0;
      }
    },
    fell() {
      routed.fallback += 1;
    },
    guard(text, bound, send) {
      if (!bound) return Promise.resolve(send(undefined));
      if (gate.blocked()) {
        gate.skip("breaker");
        return Promise.resolve(send(undefined));
      }
      const found = gate.shape(text, () => ({
        name: `${prefix}${String(shapes.size)}`,
      }));
      if (typeof found === "string") {
        gate.skip(found);
        return Promise.resolve(send(undefined));
      }
      return Promise.resolve(send((found as { name: string }).name)).then(
        (result) => {
          gate.ran();
          return result;
        },
        (error: unknown) => {
          if (!gate.pooler(codeOf(error))) throw error;
          gate.fell();
          return Promise.resolve(send(undefined)).then(undefined, (again: unknown) => {
            throw codeOf(again) === "25P02" ? error : again;
          });
        },
      );
    },
    report: () => ({
      mode: "named",
      breaker: latched ? "latched" : now() < until ? "open" : "closed",
      routed: { ...routed },
      unnamedBecause: { ...because },
    }),
  };

  function warn(what: string): void {
    if (warned) return;
    warned = true;
    console.warn(
      `okmodel: ${config.label} named statements are off. The server reported ${what}, which a transaction-mode pooler does when it does not track prepared statements. Calls run unnamed.\n` +
        "help: Connect to the database directly or through a session-mode pooler, set max_prepared_statements above 0 on PgBouncer 1.21 or newer, or leave prepared out.",
    );
  }

  return gate;
}

/** The SQLSTATE of a driver error, or an empty string. */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "";
}

/** Ten base 36 characters from the platform's random source. */
function randomPart(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let out = "";
  for (const byte of bytes) out += (byte % 36).toString(36);
  return out;
}
