/**
 * Every accepted form of the `watch` and `partition` table options.
 *
 * Each case is data: the argument the option took before 0.12 and takes now as
 * the argument of `watch()` or `partition()`. `build(case, wrap)` makes the
 * table either way, so the same list drove the old plain-data run and drives the
 * value run. The catalog hash and the planned SQL of each case were recorded on
 * 0.11 (`hashes.json`) and must not change.
 */

import { t, table } from "../../../src/dialects/pg/index.js";

/** One declared form. `options` is the table's other options. */
export type FormCase = {
  readonly name: string;
  readonly columns: Readonly<Record<string, object>>;
  readonly options: Readonly<Record<string, unknown>>;
  readonly watch?: unknown;
  readonly partition?: unknown;
};

const KEYED = { id: t.integer(), at: t.timestamptz(), region: t.text(), body: t.text() };

/** Watch forms: no argument, push false, a feed with a duration, both. */
export const WATCH_FORMS: readonly FormCase[] = [
  { name: "watch true", columns: { id: t.integer().primaryKey() }, options: {}, watch: true },
  {
    name: "watch push false",
    columns: { id: t.integer().primaryKey() },
    options: {},
    watch: { push: false },
  },
  {
    name: "watch feed keep 7d",
    columns: { id: t.integer().primaryKey() },
    options: {},
    watch: { feed: { keep: "7d" } },
  },
  {
    name: "watch push false and feed keep 12h",
    columns: { id: t.integer().primaryKey() },
    options: {},
    watch: { push: false, feed: { keep: "12h" } },
  },
  {
    name: "watch feed keep in milliseconds",
    columns: { id: t.integer().primaryKey() },
    options: {},
    watch: { feed: { keep: 86_400_000 } },
  },
];

/** Partition forms: a range rule, a hash count, external children, and explicit children. */
export const PARTITION_FORMS: readonly FormCase[] = [
  {
    name: "partition range rule with at, from, and ahead",
    columns: KEYED,
    options: { primaryKey: ["id", "at"] },
    partition: {
      by: "range",
      key: "at",
      every: "month",
      at: "Asia/Riyadh",
      from: "2026-01-01",
      ahead: 3,
    },
  },
  {
    name: "partition range rule with keep and drop",
    columns: KEYED,
    options: { primaryKey: ["id", "at"] },
    partition: {
      by: "range",
      key: "at",
      every: "week",
      at: "UTC",
      from: "2026-01-05",
      ahead: 2,
      keep: { for: "13 weeks", then: "drop" },
    },
  },
  {
    name: "partition range rule on an integer key",
    columns: { id: t.integer(), body: t.text() },
    options: { primaryKey: ["id"] },
    partition: { by: "range", key: "id", every: "1000", from: "0", ahead: 3 },
  },
  {
    name: "partition hash count",
    columns: KEYED,
    options: { primaryKey: ["id", "region"] },
    partition: { by: "hash", key: "region", count: 4 },
  },
  {
    name: "partition hash on two key columns",
    columns: KEYED,
    options: { primaryKey: ["id", "at", "region"] },
    partition: { by: "hash", key: ["at", "region"], count: 2 },
  },
  {
    name: "partition external range",
    columns: KEYED,
    options: { primaryKey: ["id", "at"] },
    partition: { by: "range", key: "at", children: "external" },
  },
  {
    name: "partition external list",
    columns: KEYED,
    options: { primaryKey: ["id", "region"] },
    partition: { by: "list", key: "region", children: "external" },
  },
  {
    name: "partition external hash",
    columns: KEYED,
    options: { primaryKey: ["id", "region"] },
    partition: { by: "hash", key: "region", children: "external" },
  },
  {
    name: "partition list with explicit children",
    columns: KEYED,
    options: {
      primaryKey: ["id", "region"],
      partitions: { eu: { in: ["eu", "uk"] }, rest: { default: true } },
    },
    partition: { by: "list", key: "region" },
  },
  {
    name: "partition range with explicit children and at",
    columns: KEYED,
    options: {
      primaryKey: ["id", "at"],
      partitions: {
        p2026q1: { from: "2026-01-01", to: "2026-04-01" },
        p2026q2: { from: "2026-04-01", to: "2026-07-01" },
      },
    },
    partition: { by: "range", key: "at", at: "UTC" },
  },
];

/**
 * Builds one table from a case.
 *
 * @param form - The case
 * @param wrap - How a feature argument becomes the option. Identity for the plain-data run
 * @returns The table
 */
export function build(
  form: FormCase,
  wrap: { readonly watch: (arg: unknown) => unknown; readonly partition: (arg: unknown) => unknown },
) {
  const options: Record<string, unknown> = { ...form.options };
  if (form.watch !== undefined) options.watch = wrap.watch(form.watch);
  if (form.partition !== undefined) options.partition = wrap.partition(form.partition);
  return table("things", form.columns as never, options as never);
}
