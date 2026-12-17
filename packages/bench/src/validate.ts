/**
 * Times one typical insert validation.
 *
 * No database. The schema is built in memory and every call runs the rules a
 * write runs, through `validators(app)`. Each timing is the median of
 * {@link RUNS} runs of {@link CALLS} calls after a warm-up. Timings are
 * written to `results/validate.json`. Baselines are not enforced.
 *
 * `validate-write.ts` times the typed write and the first validated write.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { schema, table, t } from "../../../src/dialects/pg/index.js";
import { v, validators } from "../../../src/runtime/validate/index.js";

/** Calls per run. */
const CALLS = 50_000;
/** Runs per surface. The report is their median. */
const RUNS = 9;
/** Calls before the first timed run. */
const WARM = 5_000;

const tasks = table("tasks", {
  id: t.uuid(),
  title: t.varchar(80).validate([v.trim(), v.min(1, "title_required")]),
  status: t.text().picklist(["draft", "active", "done"]),
  qty: t.integer(),
  email: t
    .text()
    .nullable()
    .validate([v.lowercase(), v.email("email_invalid")]),
  note: t.text().nullable(),
});

const app = schema({ tables: [tasks] });
const shapes = validators(app);

const body = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "  Launch plan ",
  status: "active",
  qty: 3,
  email: "Ada@Example.com",
  note: "first draft",
};

type Surface = { readonly name: string; readonly call: (value: unknown) => unknown };

const surfaces: Surface[] = [
  { name: "shapes.tasks.insert.check", call: (value) => shapes.tasks.insert.check(value) },
  {
    name: "shapes.tasks.insert[~standard].validate",
    call: (value) => shapes.tasks.insert["~standard"].validate(value),
  },
];

async function run(surface: Surface): Promise<number> {
  for (let index = 0; index < WARM; index += 1) await surface.call(body);
  const samples: number[] = [];
  for (let round = 0; round < RUNS; round += 1) {
    const started = performance.now();
    for (let index = 0; index < CALLS; index += 1) await surface.call(body);
    samples.push(((performance.now() - started) * 1_000_000) / CALLS);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(RUNS / 2)] ?? 0;
}

async function runSync(surface: Surface): Promise<number | undefined> {
  const first = surface.call(body);
  if (first instanceof Promise) {
    await first;
    return undefined;
  }
  for (let index = 0; index < WARM; index += 1) surface.call(body);
  const samples: number[] = [];
  for (let round = 0; round < RUNS; round += 1) {
    const started = performance.now();
    for (let index = 0; index < CALLS; index += 1) surface.call(body);
    samples.push(((performance.now() - started) * 1_000_000) / CALLS);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(RUNS / 2)] ?? 0;
}

const output: Record<string, unknown> = { calls: CALLS, runs: RUNS, warm: WARM, ns: {} };
const ns = output.ns as Record<string, number>;
for (const surface of surfaces) {
  const awaited = await run(surface);
  ns[`${surface.name} (awaited)`] = Math.round(awaited);
  const sync = await runSync(surface);
  if (sync !== undefined) ns[`${surface.name} (sync, no await)`] = Math.round(sync);
}

const results = join(import.meta.dir, "..", "results");
mkdirSync(results, { recursive: true });
writeFileSync(join(results, "validate.json"), `${JSON.stringify(output, null, 2)}\n`);
console.log(JSON.stringify(output));
