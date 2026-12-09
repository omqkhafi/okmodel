/**
 * `partition()`: how a table's rows are split, declared by importing it.
 *
 * `partition: partition({ by, key, ... })` on a table. The value carries the
 * compiler for the rule, so the core calls it and never imports this module or
 * `partition-compile`: an app that does not call `partition()` loads none of
 * it. `children: "external"` validates the parent only. A rule, a hash modulus, or
 * the table option `partitions` means OKM owns the children.
 */

import type { PartitionFeature, PartitionKeyword } from "../../contracts/feature.js";
import { closedKeys } from "../../contracts/option.js";
import type { ImmutableExpr } from "./expr/index.js";
import { compilePartition, refusePartitionForeignKeys } from "./partition-compile.js";

export type { PartitionEnd, PartitionKeyword, PartitionValue } from "../../contracts/feature.js";

/** Lower open end of a range bound. In a tuple, every value after it is open too. */
export const MINVALUE: PartitionKeyword = { "~bound": "MINVALUE" };

/** Upper open end of a range bound. In a tuple, every value after it is open too. */
export const MAXVALUE: PartitionKeyword = { "~bound": "MAXVALUE" };

const OPTIONS = [
  "by",
  "key",
  "width",
  "origin",
  "ahead",
  "timeZone",
  "retain",
  "modulus",
  "children",
];

/** Old names, each refused with the name that replaced it. */
const RENAMED: Readonly<Record<string, string>> = {
  every: "width",
  from: "origin",
  at: "timeZone",
  keep: "retain",
  count: "modulus",
};

/** The four forms of `partition()`, for a key of type `Key`. */
type Setup<Key> =
  | {
      readonly by: "range";
      readonly key: Key;
      readonly width: string;
      readonly origin: string;
      readonly ahead: number;
      readonly timeZone?: string;
      readonly retain?: { readonly for: string; readonly then?: "detach" | "drop" };
    }
  | {
      readonly by: "hash";
      readonly key: Key;
      readonly modulus: number;
    }
  | {
      readonly by: "range" | "list" | "hash";
      readonly key: Key;
      readonly children: "external";
    }
  | {
      readonly by: "range" | "list";
      readonly key: Key;
      readonly timeZone?: string;
    };

/**
 * What `partition()` takes for a key of column names.
 *
 * @typeParam K - Column names the key may use. The table option checks them
 */
export type PartitionSetup<K extends string = string> = Setup<K | readonly K[]>;

/**
 * What `partition()` takes for a key that is one expression of `okmodel/expr`.
 *
 * A rule (`width`) needs a column, so it is not here. The same entries of `partitions` apply.
 */
export type ExpressionSetup = Exclude<Setup<ImmutableExpr>, { readonly width: string }>;

/**
 * Declares a partitioned table.
 *
 * The key is column names or one expression, never both. An expression key takes no primary key
 * or unique constraint, and a query prunes only when it repeats the expression. The rule is
 * checked when the catalog compiles, as before: a key that is not a column, a generated key, a
 * missing `at`, and a rule with `partitions` are OKM1932 or OKM1920 there.
 *
 * @param options - Method, key, and the rule or `children: "external"`
 * @returns The value for the table option `partition`
 */
export function partition(options: ExpressionSetup): PartitionFeature<never>;
/**
 * Declares a partitioned table by column names.
 *
 * @typeParam K - Column names in the key
 * @param options - Method, key columns, and the rule or `children: "external"`
 * @returns The value for the table option `partition`
 */
export function partition<const K extends string>(options: PartitionSetup<K>): PartitionFeature<K>;
export function partition(options: ExpressionSetup | PartitionSetup): PartitionFeature<string> {
  closedKeys("partition()", options, OPTIONS, undefined, RENAMED);
  return {
    "~feature": "partition",
    fields: keyFields(options),
    compile: (input) => compilePartition({ ...input, partition: options }),
    check: refusePartitionForeignKeys,
  };
}

function keyFields(options: unknown): readonly string[] {
  const key =
    typeof options === "object" && options !== null ? Reflect.get(options, "key") : undefined;
  if (typeof key === "string") return [key];
  if (Array.isArray(key) && key.every((item) => typeof item === "string")) return key;
  return [];
}
