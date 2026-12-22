/**
 * What `prepared: named()` on Bun.sql may send, and what it reports.
 *
 * This module has no runtime import, so the runtime and the adapter share it
 * without the `bun` import.
 */

/** Catalog types a bound parameter may have. Every other type keeps the call unnamed. */
export const PARAM_TYPES: readonly string[] = [
  "text",
  "uuid",
  "bigint",
  "smallint",
  "jsonb",
  "json",
  "date",
  "timestamptz",
  "timestamp",
  "integer",
  "boolean",
  "numeric",
  "real",
  "double precision",
  "bytea",
];

/** What the runtime tells the adapter about one typed call. */
export type NamedHint =
  | {
      /** Why the call stays unnamed. The adapter counts it. */
      readonly because: string;
    }
  | {
      /** A typed call: the text sent on the named client. */
      readonly text: string;
      /** The statement changes data, so it never runs twice. */
      readonly write: boolean;
    }
  | {
      /** The text sent on the named client. */
      readonly text: string;
      /**
       * Row count only. The adapter does not read cells.
       */
      readonly count: true;
      /** The statement changes data, so it never runs twice. */
      readonly write: boolean;
    }
  | {
      /** A class raw or typed raw statement: the text sent on the named client. */
      readonly text: string;
      /** Rows are read. The shape counts against the raw budget. */
      readonly rows: true;
      /** The statement changes data, so it never runs twice. */
      readonly write: boolean;
      /**
       * Parameter types from the raw lock. Absent for class raw: the adapter then asks the server
       * after the first unnamed call succeeds.
       */
      readonly params?: readonly string[];
    };

/**
 * What `statements()` reports. Experimental.
 *
 * `routed.named` counts calls the named client answered. `routed.unnamed` counts calls that never
 * tried it, split by reason in `unnamedBecause`. `routed.fallback` counts calls that tried it and
 * ran unnamed after all.
 */
export type StatementsReport = {
  /** `named` when the pool was opened with `prepared: named()`. */
  readonly mode: "named" | "unnamed";
  /** `open` is a pause of five minutes or more. `latched` lasts until the process ends. */
  readonly breaker: "closed" | "open" | "latched";
  readonly routed: { readonly named: number; readonly unnamed: number; readonly fallback: number };
  readonly unnamedBecause: Readonly<Record<string, number>>;
};
