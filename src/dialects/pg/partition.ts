/**
 * `partition()`: how a table's rows are split, declared by importing it.
 *
 * `partition: partition({ by, key, ... })` on a table. The value carries the
 * compiler for the rule, so the core calls it and never imports this module or
 * `partition-compile`: an app that does not call `partition()` loads none of
 * it. `children: "external"` validates the parent only. A rule, a hash count, or
 * the table option `partitions` means OKM owns the children.
 */

import { OkmError } from "../../contracts/error.js";
import type { PartitionFeature, PartitionKeyword } from "../../contracts/feature.js";
import { compilePartition, refusePartitionForeignKeys } from "./partition-compile.js";

export type { PartitionEnd, PartitionKeyword, PartitionValue } from "../../contracts/feature.js";

/** Lower open end of a range bound. In a tuple, every value after it is open too. */
export const MINVALUE: PartitionKeyword = { "~bound": "MINVALUE" };

/** Upper open end of a range bound. In a tuple, every value after it is open too. */
export const MAXVALUE: PartitionKeyword = { "~bound": "MAXVALUE" };

const OPTIONS = ["by", "key", "every", "from", "ahead", "at", "keep", "count", "children"];

/**
 * What `partition()` takes.
 *
 * @typeParam K - Column names the key may use. The table option checks them
 */
export type PartitionSetup<K extends string = string> =
  | {
      readonly by: "range";
      readonly key: K | readonly K[];
      readonly every: string;
      readonly from: string;
      readonly ahead: number;
      readonly at?: string;
      readonly keep?: { readonly for: string; readonly then?: "detach" | "drop" };
    }
  | {
      readonly by: "hash";
      readonly key: K | readonly K[];
      readonly count: number;
    }
  | {
      readonly by: "range" | "list" | "hash";
      readonly key: K | readonly K[];
      readonly children: "external";
    }
  | {
      readonly by: "range" | "list";
      readonly key: K | readonly K[];
      readonly at?: string;
    };

/**
 * Declares a partitioned table.
 *
 * The rule is checked when the catalog compiles, as before: a key that is not a
 * column, a generated key, a missing `at`, and a rule with `partitions` are
 * OKM1932 or OKM1920 there.
 *
 * @typeParam K - Column names in the key
 * @param options - Method, key columns, and the rule or `children: "external"`
 * @returns The value for the table option `partition`
 */
export function partition<const K extends string>(options: PartitionSetup<K>): PartitionFeature<K> {
  const unknown = Object.keys(Object(options)).find((name) => !OPTIONS.includes(name));
  if (unknown !== undefined) {
    throw new OkmError("OKM1120", `partition() has no option ${unknown}.`, {
      fix: { summary: `The options are ${OPTIONS.join(", ")}.` },
    });
  }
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
