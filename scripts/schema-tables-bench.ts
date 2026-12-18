/**
 * Times `schemaTables()` and `filtersJsonSchema()` against `schema()`, and gates them.
 *
 * No database. It builds 200 and 1,000 tables of eight columns, with a relation on each, and
 * reports the median of {@link ROUNDS} fresh runs after a warm-up:
 *
 * - `schema()` for the table list;
 * - the first `schemaTables()` on a fresh schema value, which is the whole cost of the facts;
 * - `filtersJsonSchema()` for one spec, from the facts.
 *
 * Gates, which make the script exit 1: at 1,000 tables the first `schemaTables()` costs at most
 * {@link RATIO} of `schema()`, and one `filtersJsonSchema()` costs at most {@link SPEC_US}
 * microseconds. Run it with `bun ./scripts/schema-tables-bench.ts`. For Node, bundle it first:
 * `bun build ./scripts/schema-tables-bench.ts --target node --outfile bench.mjs` and run
 * `node bench.mjs`. Timings are one machine and indicative.
 */

import { one, schema, t, table } from "../src/dialects/pg/index.js";
import { filtersJsonSchema, schemaTables } from "../src/runtime/validate/index.js";

/** The first `schemaTables()` may cost this share of `schema()` at 1,000 tables. */
const RATIO = 0.25;
/** One `filtersJsonSchema()` may cost this many microseconds. */
const SPEC_US = 150;
/** Timed runs per row. The report is their median. */
const ROUNDS = 15;
/** Calls per timed `filtersJsonSchema()` run. */
const SPEC_CALLS = 2_000;

function tables(count: number) {
  const list = [];
  for (let index = 0; index < count; index += 1) {
    list.push(
      table(
        `t${String(index)}`,
        {
          id: t.uuid().primaryKey(),
          title: t.text(),
          body: t.text().nullable(),
          rank: t.integer().default(0),
          price: t.numeric(8, 2).nullable(),
          meta: t.jsonb().nullable(),
          createdAt: t.timestamptz().defaultNow(),
          parentId: t.uuid().nullable().references("t0"),
        },
        { relations: { parent: one("t0", "parentId") } },
      ),
    );
  }
  return list;
}

function median(samples: number[]): number {
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)] ?? 0;
}

type Row = { count: number; schemaMs: number; factsMs: number };

function measure(count: number): Row {
  const list = tables(count);
  const build = () => schema({ casing: "snake", tables: list });
  for (let warm = 0; warm < 3; warm += 1) schemaTables(build());
  const built: number[] = [];
  const facts: number[] = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const started = performance.now();
    const app = build();
    const middle = performance.now();
    schemaTables(app);
    const ended = performance.now();
    built.push(middle - started);
    facts.push(ended - middle);
  }
  return { count, schemaMs: median(built), factsMs: median(facts) };
}

function specMicros(): number {
  const app = schema({ casing: "snake", tables: tables(50) });
  const facts = schemaTables(app);
  const spec = {
    allow: { title: ["eq", "startsWith"], rank: ["between", "gt"], createdAt: ["gte"] },
    sort: ["createdAt"],
    relations: { parent: ["title"] },
  } as never;
  for (let warm = 0; warm < SPEC_CALLS; warm += 1) filtersJsonSchema(facts, "t7", spec);
  const samples: number[] = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const started = performance.now();
    for (let call = 0; call < SPEC_CALLS; call += 1) filtersJsonSchema(facts, "t7", spec);
    samples.push(((performance.now() - started) * 1_000) / SPEC_CALLS);
  }
  return median(samples);
}

const runtime = typeof Bun === "undefined" ? `Node ${process.version}` : `Bun ${Bun.version}`;
const rows = [measure(200), measure(1_000)];
const spec = specMicros();
console.log(`${runtime}, median of ${String(ROUNDS)} fresh runs`);
console.log("| tables | schema() ms | first schemaTables() ms | share |");
console.log("| --- | --- | --- | --- |");
for (const row of rows) {
  const share = ((row.factsMs / row.schemaMs) * 100).toFixed(1);
  console.log(
    `| ${String(row.count)} | ${row.schemaMs.toFixed(2)} | ${row.factsMs.toFixed(2)} | ${share}% |`,
  );
}
console.log(`filtersJsonSchema(): ${spec.toFixed(1)} µs per spec`);

const last = rows[rows.length - 1];
const problems: string[] = [];
if (last !== undefined && last.factsMs > last.schemaMs * RATIO) {
  problems.push(
    `schemaTables() is ${((last.factsMs / last.schemaMs) * 100).toFixed(1)}% of schema() at ${String(last.count)} tables, over ${String(RATIO * 100)}%`,
  );
}
if (spec > SPEC_US)
  problems.push(`filtersJsonSchema() is ${spec.toFixed(1)} µs, over ${String(SPEC_US)}`);
if (problems.length > 0) {
  for (const problem of problems) console.error(`schema-tables-bench: ${problem}`);
  process.exit(1);
}
