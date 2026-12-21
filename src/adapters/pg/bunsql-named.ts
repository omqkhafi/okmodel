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
 *
 * Bun names a statement `P0`, `P1`, ... by a counter on each connection and has no option to
 * change it, so two clients that share a server connection (a transaction-mode pooler that does
 * not track statements) use the same name for different text, and a cached `Bind` can run the
 * other client's statement without an error. The first named call therefore checks the
 * endpoint ({@link sharesServerConnections}) and runs unnamed when the answer is not "no".
 */

import { SQL as BunSQL } from "bun";

import type { WireValue } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import type { ReservedSQL, SQL } from "./bun-sql.js";
import { PROVEN_TEXT, type NamedHint, type StatementsReport } from "./bunsql-shared.js";
import { closeWithin } from "./bun-close.js";
import { idleMs } from "./idle-ms.js";
import { createGate } from "./named-gate.js";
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

/** The answer of {@link sharesServerConnections}: no sign of sharing, a sign of it, or no answer. */
type Sharing = "none" | "unknown" | { readonly what: string };

/**
 * Looks for two clients on one server connection, which is what makes Bun's statement names unsafe.
 *
 * Two reserved connections of a throwaway client prepare different text at the same time. Bun names
 * both `P0`. A third connection then holds a transaction open, which pins one server connection
 * behind a pooler, and each of the two runs its statement again. Every answer carries the
 * statement's own marker. A direct connection, a session-mode pooler, and a pooler that tracks
 * statements (PgBouncer 1.21 or newer with `max_prepared_statements` above 0) answer every call
 * from its own statement. A pooler that passes names through to whichever server connection a
 * transaction lands on answers one with the other's text or refuses the name (`42P05`, `26000`),
 * and a pool of one server connection makes the second wait. A direct connection never waits.
 *
 * The probe client is closed before the first named call. An error that is not one of those
 * is `unknown`: the call runs unnamed and the next call asks again.
 *
 * @param config - Where the named client connects
 * @returns Whether a sign of sharing was seen
 */
async function sharesServerConnections(config: NamedConfig): Promise<Sharing> {
  const probe = new BunSQL(config.url, {
    max: 3,
    idleTimeout: 1,
    maxLifetime: 0,
    prepare: true,
    bigint: false,
    connectionTimeout: 5,
    connection: {
      application_name: "okmodel-named-probe",
      ...(config.searchPath !== undefined ? { search_path: config.searchPath } : {}),
    },
    ...(config.ssl !== undefined ? { tls: config.ssl } : {}),
    ...(config.channelBinding !== undefined ? { channelBinding: config.channelBinding } : {}),
  }) as unknown as SQL;
  const reserved: ReservedSQL[] = [];
  try {
    for (let index = 0; index < 3; index += 1) reserved.push(await probe.reserve());
    const [first, second, pin] = reserved as [ReservedSQL, ReservedSQL, ReservedSQL];
    const tag = crypto.randomUUID();
    const textOf = (who: string): string =>
      `select $1::text as v, '${who}' as who /* okm ${tag} */`;
    const run = async (client: ReservedSQL, who: string): Promise<boolean> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(WAITED)), PROBE_WAIT_MS);
      });
      try {
        const rows = (await Promise.race([client.unsafe(textOf(who), ["x"]), late])) as readonly {
          readonly who: string;
        }[];
        return rows[0]?.who === who;
      } finally {
        clearTimeout(timer);
      }
    };
    const both = async (): Promise<boolean> => {
      const answers = await Promise.all([run(first, "a"), run(second, "b")]);
      return answers[0] && answers[1];
    };
    let own = await both();
    for (let round = 0; round < 4 && own; round += 1) {
      await pin.unsafe("begin");
      try {
        await pin.unsafe("select 1");
        own = await both();
      } finally {
        await pin.unsafe("commit").catch(() => undefined);
      }
    }
    return own ? "none" : { what: "an answer from another client's statement" };
  } catch (error) {
    const errno = (error as { errno?: unknown } | null)?.errno;
    if (errno === "42P05") return { what: "a prepared statement that already exists (42P05)" };
    if (errno === "26000") return { what: "a prepared statement that does not exist (26000)" };
    if (error instanceof Error && error.message === WAITED) {
      return {
        what: "a wait for a second server connection that a direct connection does not have",
      };
    }
    return "unknown";
  } finally {
    for (const client of reserved) {
      try {
        client.release();
      } catch {
        // A connection the failed call already dropped.
      }
    }
    await closeWithin(probe, 1_000);
  }
}

const WAITED = "okm-probe-wait";
/** What a call gets when the endpoint was not shown to give each client its own server connection. */
const REFUSED = Symbol("okm.named.refused");
/** Longest the probe waits for one answer. A direct connection answers in a round trip. */
const PROBE_WAIT_MS = 2_000;

/**
 * Opens the bookkeeping for one pool's named client. No socket opens until a call is routed.
 *
 * @param config - Where the client connects and how a call falls back
 * @returns The named client
 */
export function createNamed(config: NamedConfig): Named {
  const gate = createGate({
    label: "Bun.sql",
    onTrip() {
      void reset();
    },
    ...(config.now !== undefined ? { now: config.now } : {}),
    ...(config.random !== undefined ? { random: config.random } : {}),
  });
  let client: SQL | undefined;
  /** The check of this endpoint. Kept once it found no sharing. Dropped when it refused or had no answer. */
  let checked: Promise<boolean> | undefined;
  let proven = false;

  const verify = (): Promise<boolean> =>
    (checked ??= sharesServerConnections(config).then((found) => {
      if (found === "none") {
        proven = true;
        return true;
      }
      checked = undefined;
      if (found !== "unknown") gate.refuse(found.what);
      return false;
    }));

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
  const shapeOf = (
    hint:
      | { readonly text: string; readonly columns: readonly number[] }
      | { readonly text: string; readonly count: true },
  ) => {
    const key = "count" in hint ? `count\0${hint.text}` : hint.text;
    const count = "count" in hint;
    const found = gate.shape<Shape>(key, () => {
      if (!count) {
        for (const type of hint.columns) if (!PROVEN_TEXT.includes(type)) return "column-type";
      }
      return {
        columns: count ? [] : hint.columns,
        count,
        seen: undefined,
        demoted: false,
      };
    });
    return typeof found === "string" ? found : found.demoted ? "demoted" : found;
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

  const attempt = (
    hint: { readonly text: string; readonly write: boolean },
    shape: Shape,
    text: string,
    params: readonly WireValue[] | undefined,
  ): WireQuery => {
    const plain = (): WireQuery => {
      gate.fell();
      return config.unnamed(text, params);
    };
    const send = (): Promise<unknown> =>
      open()
        .unsafe(hint.text, [...(params as readonly WireValue[])])
        .raw();
    let pending: Promise<unknown>;
    try {
      pending = proven ? send() : verify().then((safe) => (safe ? send() : REFUSED));
    } catch (error) {
      return Promise.reject(error) as WireQuery;
    }
    return pending.then(
      (result) => {
        if (result === REFUSED) return plain();
        if (!shape.count) {
          const columns = (result as { columns?: unknown }).columns;
          if (!sameColumns(shape, columns)) {
            shape.demoted = true;
            // A write that returned rows has run. It is not run again.
            if (hint.write) throw changed();
            return plain();
          }
        }
        gate.ran();
        return shape.count ? counted(result) : result;
      },
      (error: unknown) => {
        const errno = (error as { errno?: unknown } | null)?.errno;
        const state = typeof errno === "string" ? errno : "";
        const message = error instanceof Error ? error.message : "";
        if (gate.pooler(state)) return plain();
        if (state === "0A000") return plain();
        if (state === "XX000" && message.includes("cache lookup failed for type")) {
          shape.demoted = true;
          return plain();
        }
        if (state === "08P01") {
          gate.trip();
          return plain();
        }
        if (
          message === "Connection closed" ||
          message === "connection must be a PostgresSQLConnection"
        ) {
          gate.trip();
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
      if ("because" in hint) return gate.skip(hint.because);
      if (params === undefined || params.length === 0) return gate.skip("no-parameters");
      if (gate.blocked()) return gate.skip("breaker");
      const shape = shapeOf(hint);
      if (typeof shape === "string") return gate.skip(shape);
      return (_text, _params) => attempt(hint, shape, text, params);
    },
    report: () => gate.report(),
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
function counted(result: unknown): {
  readonly count: number;
  readonly rows: readonly [][];
} {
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
