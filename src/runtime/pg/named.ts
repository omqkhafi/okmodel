/**
 * `named()`: named prepared statements, declared by importing it.
 *
 * `prepared: named()` on `connect` turns on named statements. Postgres.js,
 * node-postgres, and Neon send every statement that has parameters named, up to 512 shapes per pool. Bun.sql runs the typed
 * calls whose statement and result types are proven safe on a second client and
 * everything else unnamed; `named({ max })` sets that client's connections. The
 * value carries the hint code and the Bun.sql client, so the core calls it and
 * never imports this module: an app that does not call `named()` loads none of it.
 *
 * Behind a transaction-mode pooler it needs PgBouncer 1.21 or newer with
 * `max_prepared_statements` above 0. Elsewhere it turns itself off on the first refusal.
 */

import type { NamedFeature } from "../../contracts/feature.js";
import { OkmError } from "../../contracts/error.js";
import { closedKeys, refuseValue } from "../../contracts/option.js";
import { readOptions, writeOptions } from "../named.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let bunsqlNamedModule: Promise<typeof import("../../adapters/pg/bunsql-named.js")> | undefined;

/** What `named()` takes. */
export type NamedSetup = {
  /**
   * Connections of the Bun.sql named client. Omitted means the smaller of the pool `max` and 4.
   *
   * Bun opens every connection of a client on first use. The named client opens on
   * the first named call, so a pool can hold `max` plus this many connections.
   */
  readonly max?: number;
};

/** Every `named()` value of this process, so a migration can recycle their clients. */
const RECYCLE = Symbol.for("okm.named.recycle");

/**
 * Declares named statements.
 *
 * @param options - `max`, the connections of the Bun.sql named client
 * @returns The value for the connect option `prepared`
 */
export function named(options: NamedSetup = {}): NamedFeature {
  if (typeof options !== "object" || options === null) {
    refuseValue("named()", "its options", options, "Pass { max } or nothing.");
  }
  closedKeys("named()", options, ["max"]);
  if (options.max !== undefined && (!Number.isInteger(options.max) || options.max < 1)) {
    refuseValue("named()", "the option `max`", options.max, "Pass a positive integer.");
  }
  const pools = new Set<() => Promise<void>>();
  const recycle = async (): Promise<void> => {
    await Promise.all([...pools].map((close) => close()));
  };
  const all = globalThis as { [RECYCLE]?: Set<() => Promise<void>> };
  (all[RECYCLE] ??= new Set()).add(recycle);
  return {
    "~feature": "named",
    max: options.max,
    readOptions: readOptions as NamedFeature["readOptions"],
    writeOptions: writeOptions as NamedFeature["writeOptions"],
    open: () => (bunsqlNamedModule ??= import("../../adapters/pg/bunsql-named.js")),
    refuseTopology,
    track(close) {
      pools.add(close);
      return () => void pools.delete(close);
    },
    recycle,
  };
}

/** OKM1120 for named statements with a primary and replicas on Bun.sql. */
function refuseTopology(): OkmError {
  return new OkmError(
    "OKM1120",
    "named() does not apply to a primary and replicas on Bun.sql yet.",
    {
      kind: "invalid",
      fix: {
        summary: "Pass one URL, or leave prepared out. The named client serves one endpoint.",
      },
    },
  );
}
