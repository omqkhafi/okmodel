/**
 * What `prepared: named()` on Bun.sql may send, what it expects back, and what it reports.
 *
 * This module has no runtime import, so the runtime and the adapter share it
 * without the `bun` import. `tests/bunsql-named-oids-pg.test.ts` derives
 * {@link PROVEN_TEXT} from the server and fails when the list differs.
 */

/**
 * Result column types Bun delivers as text on a named statement.
 *
 * The eleven binary ones are `bool`, `bytea`, `int4`, `float4`, `float8`,
 * `time`, `timestamp`, `timestamptz`, `numeric`, `int4[]`, and `float4[]`. They
 * and domains over them are not here.
 */
export const PROVEN_TEXT: readonly number[] = [
  18, 19, 20, 21, 25, 26, 27, 28, 29, 114, 142, 143, 199, 600, 601, 602, 603, 604, 628, 629, 650,
  651, 718, 719, 774, 775, 790, 791, 829, 869, 1000, 1001, 1002, 1003, 1005, 1009, 1010, 1011, 1012,
  1014, 1015, 1016, 1017, 1018, 1019, 1020, 1022, 1027, 1028, 1040, 1041, 1042, 1043, 1082, 1115,
  1182, 1183, 1185, 1186, 1187, 1231, 1266, 1270, 1560, 1561, 1562, 1563, 2949, 2950, 2951, 2970,
  3220, 3221, 3614, 3615, 3643, 3645, 3802, 3807, 3904, 3905, 3906, 3907, 3908, 3909, 3910, 3911,
  3912, 3913, 3926, 3927, 5038, 5039,
];

/**
 * Catalog type to the OID its result column has.
 *
 * `timestamptz` reads as `text` because the planner formats it in SQL.
 */
export const RESULT_OID: Readonly<Record<string, number>> = {
  text: 25,
  uuid: 2950,
  bigint: 20,
  smallint: 21,
  jsonb: 3802,
  json: 114,
  date: 1082,
  timestamptz: 25,
};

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
      /** The text sent on the named client. */
      readonly text: string;
      /** The type OID of every result column, in order. Empty when the statement returns none. */
      readonly columns: readonly number[];
      /** The statement changes data, so it never runs twice. */
      readonly write: boolean;
    }
  | {
      /** The text sent on the named client. */
      readonly text: string;
      /**
       * Row count only.
       *
       * The adapter does not read cells and does not compare result column OIDs.
       * `returning 1` is int4, which Bun delivers in binary on a named statement.
       */
      readonly count: true;
      /** The statement changes data, so it never runs twice. */
      readonly write: boolean;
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
