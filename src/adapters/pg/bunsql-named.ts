/**
 * Named statements for Bun.sql (`prepared: named()`).
 *
 * Bun prepares only through a pool option, so a second client with `prepare:
 * true` runs the statements the runtime proved safe. Everything else stays on
 * the unnamed client. This module loads on the first hinted call. The default
 * mode never imports it.
 *
 * Bun reads some result types in binary on a named statement (`int4`, `bool`,
 * `numeric`, `float4`, `float8`, `bytea`, `timestamp`, `timestamptz`, `time`,
 * `int4[]`, `float4[]`), and a json string parameter is encoded twice. The
 * runtime only hints statements whose result types are in {@link PROVEN_TEXT}.
 * Every result is checked against the hint before it is read. A count hint
 * (`countOnly`) is the exception: the caller reads the row count, so the
 * adapter does not decode cells and does not compare result column OIDs.
 * `returning 1` is int4, which is binary on a named statement.
 */

import { SQL as BunSQL } from "bun";

import type { WireValue } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import type { SQL } from "./bun-sql.js";
import { PROVEN_TEXT, type NamedHint, type StatementsReport } from "./bunsql-shared.js";
import { closeWithin } from "./bun-close.js";
import { idleMs } from "./idle-ms.js";
import type { WireQuery } from "./session.js";

/** What {@link createNamed} needs from the pool that owns it. */
export type NamedConfig = {
  readonly url: string;
  /** Connections of the named client. */
  readonly max: number;
  readonly idleTimeoutMs: number | undefined;
  readonly searchPath: string | undefined;
  readonly ssl: unknown;
  /** SCRAM channel binding, passed as Bun.sql `channelBinding`. */
  readonly channelBinding?: "disable" | "prefer" | "require";
  /** Runs the same statement on the unnamed client. */
  readonly unnamed: (text: string, params: readonly WireValue[] | undefined) => WireQuery;
  /** Clock and jitter, replaced by a test. */
  readonly now?: () => number;
  readonly random?: () => number;
};

/** Sends one statement. The session calls it in place of its own sender. */
export type Sender = (text: string, params: readonly WireValue[] | undefined) => WireQuery;

/** The named client of one pool. */
export type Named = {
  /**
   * Picks the sender for one call.
   *
   * @returns The sender, or `undefined` when the call runs unnamed
   */
  route(
    text: string,
    params: readonly WireValue[] | undefined,
    hint: NamedHint,
  ): Sender | undefined;
  report(): StatementsReport;
  /** Closes the client. */
  close(): Promise<void>;
};

type Shape = {
  readonly columns: readonly number[];
  /** Row count only. Cells stay unread and column OIDs are not compared. */
  readonly count: boolean;
  seen: unknown;
  demoted: boolean;
};

const MINUTE = 60_000;
const SHAPES = 512;
const TEXT = 16_384;

/**
 * Opens the bookkeeping for one pool's named client. No socket opens until a call is routed.
 *
 * @param config - Where the client connects and how a call falls back
 * @returns The named client
 */
export function createNamed(config: NamedConfig): Named {
  const now = config.now ?? Date.now;
  const random = config.random ?? Math.random;
  const shapes = new Map<string, Shape>();
  const because: Record<string, number> = {};
  const routed = { named: 0, unnamed: 0, fallback: 0 };
  const trips: number[] = [];
  const stale: number[] = [];
  let client: SQL | undefined;
  let until = 0;
  let step = 0;
  let latched = false;
  let warned = false;

  const skip = (reason: string): undefined => {
    because[reason] = (because[reason] ?? 0) + 1;
    routed.unnamed += 1;
    return undefined;
  };
  const open = (): SQL =>
    (client ??= new BunSQL(config.url, {
      max: config.max,
      idleTimeout: idleMs(config.idleTimeoutMs) / 1_000,
      maxLifetime: 0,
      prepare: true,
      bigint: false,
      connectionTimeout: 5,
      connection: {
        application_name: "okmodel-named",
        ...(config.searchPath !== undefined ? { search_path: config.searchPath } : {}),
      },
      ...(config.ssl !== undefined ? { tls: config.ssl } : {}),
      ...(config.channelBinding !== undefined ? { channelBinding: config.channelBinding } : {}),
    }) as unknown as SQL);
  const reset = async (): Promise<void> => {
    const old = client;
    client = undefined;
    if (old !== undefined) await closeWithin(old, 1_000);
  };
  // Open 5 minutes, then 10, 20, 40, 60, with 20 percent jitter. The third trip in an hour latches.
  // Calls already in flight when it opens fail the same way. They do not count again.
  const trip = (): void => {
    const at = now();
    if (latched || at < until) return;
    while (trips.length > 0 && at - (trips[0] as number) >= 60 * MINUTE) trips.shift();
    trips.push(at);
    if (trips.length >= 3) latched = true;
    until = at + Math.min(5 * MINUTE * 2 ** step, 60 * MINUTE) * (0.8 + 0.4 * random());
    step += 1;
    void reset();
  };
  const shapeOf = (
    hint:
      | { readonly text: string; readonly columns: readonly number[] }
      | { readonly text: string; readonly count: true },
  ) => {
    const key = "count" in hint ? `count\0${hint.text}` : hint.text;
    const found = shapes.get(key);
    if (found !== undefined) return found.demoted ? "demoted" : found;
    if (hint.text.length > TEXT) return "oversize";
    if (shapes.size >= SHAPES) return "cap";
    const count = "count" in hint;
    if (!count) {
      for (const type of hint.columns) if (!PROVEN_TEXT.includes(type)) return "column-type";
    }
    const made: Shape = {
      columns: count ? [] : hint.columns,
      count,
      seen: undefined,
      demoted: false,
    };
    shapes.set(key, made);
    return made;
  };
  const sameColumns = (shape: Shape, columns: unknown): boolean => {
    if (columns === shape.seen) return true;
    const list = (columns ?? []) as readonly { readonly type: number }[];
    if (list.length !== shape.columns.length) return false;
    for (let index = 0; index < list.length; index += 1) {
      if ((list[index] as { type: number }).type !== shape.columns[index]) return false;
    }
    shape.seen = columns;
    return true;
  };
  const warnPooler = (): void => {
    if (warned) return;
    warned = true;
    console.warn(
      "okmodel: Bun.sql named statements are off. The server reported a prepared statement that already exists (42P05), which a transaction-mode pooler does when it does not track prepared statements. Calls run unnamed.\n" +
        "help: Connect to the database directly or through a session-mode pooler, set max_prepared_statements above 0 on PgBouncer 1.21 or newer, or leave prepared out.",
    );
  };

  const attempt = (
    hint: { readonly text: string; readonly write: boolean },
    shape: Shape,
    text: string,
    params: readonly WireValue[] | undefined,
  ): WireQuery => {
    const plain = (): WireQuery => {
      routed.fallback += 1;
      return config.unnamed(text, params);
    };
    let pending: Promise<unknown>;
    try {
      pending = open()
        .unsafe(hint.text, [...(params as readonly WireValue[])])
        .raw();
    } catch (error) {
      return Promise.reject(error) as WireQuery;
    }
    return pending.then(
      (result) => {
        if (!shape.count) {
          const columns = (result as { columns?: unknown }).columns;
          if (!sameColumns(shape, columns)) {
            shape.demoted = true;
            // A write that returned rows has run. It is not run again.
            if (hint.write) throw changed();
            return plain();
          }
        }
        routed.named += 1;
        if (until !== 0 && now() >= until) {
          until = 0;
          step = 0;
        }
        return shape.count ? counted(result) : result;
      },
      (error: unknown) => {
        const errno = (error as { errno?: unknown } | null)?.errno;
        const state = typeof errno === "string" ? errno : "";
        const message = error instanceof Error ? error.message : "";
        if (state === "42P05") {
          warnPooler();
          trip();
          return plain();
        }
        if (state === "26000") {
          const at = now();
          while (stale.length > 0 && at - (stale[0] as number) >= MINUTE) stale.shift();
          stale.push(at);
          if (stale.length >= 2) trip();
          return plain();
        }
        if (state === "0A000") return plain();
        if (state === "XX000" && message.includes("cache lookup failed for type")) {
          shape.demoted = true;
          return plain();
        }
        if (state === "08P01") {
          trip();
          return plain();
        }
        if (
          message === "Connection closed" ||
          message === "connection must be a PostgresSQLConnection"
        ) {
          trip();
          // The statement may have run before the socket closed. A read starts again. A write does not.
          if (hint.write) throw error;
          return plain();
        }
        throw error;
      },
    ) as WireQuery;
  };

  return {
    route(text, params, hint) {
      if ("because" in hint) return skip(hint.because);
      if (params === undefined || params.length === 0) return skip("no-parameters");
      if (latched || now() < until) return skip("breaker");
      const shape = shapeOf(hint);
      if (typeof shape === "string") return skip(shape);
      return (_text, _params) => attempt(hint, shape, text, params);
    },
    report: () => ({
      mode: "named",
      breaker: latched ? "latched" : now() < until ? "open" : "closed",
      routed: { ...routed },
      unnamedBecause: { ...because },
    }),
    close: reset,
  };
}

/**
 * The row count, with an empty row per result so no cell is read.
 *
 * A named `returning 1` is int4. Bun delivers that cell in binary. The caller
 * only needs how many rows came back.
 *
 * @param result - The driver's raw result
 * @returns A result whose rows have no cells
 */
function counted(result: unknown): { readonly count: number; readonly rows: readonly [][] } {
  const length = Array.isArray(result) ? result.length : 0;
  const rows: [][] = [];
  for (let index = 0; index < length; index += 1) rows.push([]);
  return { count: length, rows };
}

function changed(): OkmError {
  return new OkmError(
    "OKM1120",
    "The result columns of a named statement changed while it ran, and the write had already happened.",
    {
      kind: "unavailable",
      fix: {
        summary:
          "Read the row to see the write, and do not run it again. The statement now runs unnamed.",
      },
    },
  );
}
