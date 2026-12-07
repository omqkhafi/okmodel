/**
 * What validation costs a typed write, from a built `dist/`.
 *
 * Two measurements, each in fresh processes with a stub pool and no database:
 *
 * - `write`: one typed `insert` against a table with no rules, with four
 *   rules declared, and with the checks its column types imply only. The wire
 *   is a constant, so the time is the client: planning, the validation step,
 *   binding, and decoding. The sample is the median of {@link RUNS} runs of
 *   {@link CALLS} calls after a warm-up.
 * - `first`: the first validated write in a fresh process, split into the
 *   import of the validate module, the schema, and the write itself.
 *
 * The script reads whichever form the build has. Before 0.12 a table validated
 * when `validation: true` was set and the engine loaded on the first write.
 * Since 0.12 a table validates when it holds a rule, and the rule carries the
 * engine. The same script ran on both builds, so the rows compare.
 *
 *   bun ./packages/bench/src/validate-write.ts [write|first] [--dist path] [--runs 20] [--json path]
 *
 * Run `bun run build` first. Nothing fails on a number. Timings are one machine.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { DriverPool, ExecuteResult } from "../../../src/contracts/driver.js";

/** Calls per run, runs per sample, and calls before the first run. */
const CALLS = 5_000;
const RUNS = 9;
const WARM = 2_000;

// oxlint-disable-next-line typescript/no-explicit-any
type Loose = any;

const ROW: ExecuteResult = { rows: [["1", "a", "1"]], count: 1, notices: [] };
const NONE: ExecuteResult = { rows: [], count: 1, notices: [] };
const VERSION: ExecuteResult = {
  rows: [["170000", "PostgreSQL 17 (stub)", null, "public"]],
  count: 1,
  notices: [],
};

function constantPool(): DriverPool {
  const answer = (text: string): Promise<ExecuteResult> =>
    Promise.resolve(
      text.charCodeAt(0) === 115 /* s */
        ? text.includes("server_version_num")
          ? VERSION
          : ROW
        : text.includes(" returning ")
          ? ROW
          : NONE,
    );
  const connection = {
    execute: answer,
    batch: () => Promise.resolve([]),
    release: () => Promise.resolve(),
  };
  return {
    capabilities: { transactions: "interactive", stream: false, listen: false, cancel: false },
    execute: answer,
    batch: () => Promise.resolve([]),
    reserve: () => Promise.resolve(connection),
    stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
    close: () => Promise.resolve(),
  };
}

/** The three tables the write rows time. */
type Kind = "none" | "rules" | "derived";

const KINDS: readonly Kind[] = ["none", "rules", "derived"];

const BODY = {
  id: 1,
  title: "  Launch plan ",
  status: "active",
  qty: 3,
  email: "Ada@Example.com",
};

async function load(dist: string, path: string): Promise<Loose> {
  return import(pathToFileURL(join(dist, `${path}.js`)).href);
}

/** Builds the table and the schema of one kind, in the form this build has. */
async function build(dist: string, kind: Kind): Promise<{ schema: unknown; table: string }> {
  const pg = await load(dist, "dialects/pg/index");
  const validate = await load(dist, "runtime/validate/index");
  const { schema, table, t } = pg;
  const { v } = validate;
  const declared = typeof validate.validators === "function";
  const rules = kind === "rules";
  const columns = {
    id: t.integer().primaryKey(),
    title: rules ? t.varchar(80).validate([v.trim(), v.min(1, "title_required")]) : t.varchar(80),
    status: t.text().picklist(["draft", "active", "done"]),
    qty: t.integer(),
    email: rules ? t.text().validate([v.lowercase(), v.email("email_invalid")]) : t.text(),
  };
  if (declared) {
    const options = kind === "derived" ? { validate: [v.derived()] } : undefined;
    const items =
      options === undefined ? table("items", columns) : table("items", columns, options);
    return { schema: schema({ tables: [items] }), table: "items" };
  }
  const items =
    kind === "none" ? table("items", columns) : table("items", columns, { validation: true });
  return {
    schema: schema(kind === "none" ? { tables: [items] } : { tables: [items], validation: true }),
    table: "items",
  };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

async function writeChild(dist: string, kind: Kind): Promise<void> {
  const { connect } = await load(dist, "runtime/pg/pglite");
  const built = await build(dist, kind);
  const db = (await connect(constantPool(), { schema: built.schema })) as Loose;
  await db.connected;
  const run = (): Promise<unknown> => db.items.insert({ ...BODY });
  for (let i = 0; i < WARM; i += 1) await run();
  const wall: number[] = [];
  for (let r = 0; r < RUNS; r += 1) {
    const started = performance.now();
    for (let i = 0; i < CALLS; i += 1) await run();
    wall.push(((performance.now() - started) * 1000) / CALLS);
  }
  await db.close();
  console.log(JSON.stringify({ us: median(wall) }));
}

async function firstChild(dist: string): Promise<void> {
  const started = performance.now();
  const { connect } = await load(dist, "runtime/pg/pglite");
  await load(dist, "runtime/validate/index");
  const imported = performance.now();
  const built = await build(dist, "rules");
  const db = (await connect(constantPool(), { schema: built.schema })) as Loose;
  await db.connected;
  const connected = performance.now();
  await db.items.insert({ ...BODY });
  const written = performance.now();
  await db.close();
  console.log(
    JSON.stringify({
      importMs: imported - started,
      schemaMs: connected - imported,
      firstWriteMs: written - connected,
      totalMs: written - started,
    }),
  );
}

function argument(name: string, fallback: string): string {
  const at = process.argv.indexOf(name);
  return at === -1 ? fallback : (process.argv[at + 1] ?? fallback);
}

async function sample(args: readonly string[]): Promise<Loose> {
  const proc = Bun.spawn(["bun", import.meta.path, ...args], {
    stdout: "pipe",
    stderr: "inherit",
    env: { ...process.env, BUN_OPTIONS: "" },
  });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return JSON.parse(out.trim().split("\n").pop() ?? "{}");
}

const command = process.argv[2] ?? "write";
const dist = resolve(argument("--dist", join(import.meta.dir, "..", "..", "..", "dist")));
if (command === "child-write") {
  await writeChild(dist, argument("--kind", "none") as Kind);
} else if (command === "child-first") {
  await firstChild(dist);
} else {
  const runs = Number(argument("--runs", command === "first" ? "20" : "5"));
  const out: Record<string, unknown> = { dist, runs };
  if (command === "write") {
    const rows: Record<string, number> = {};
    for (const kind of KINDS) {
      const samples: number[] = [];
      for (let i = 0; i < runs; i += 1) {
        samples.push((await sample(["child-write", "--dist", dist, "--kind", kind])).us as number);
      }
      rows[kind] = Math.round(median(samples) * 1000) / 1000;
    }
    out.insertUs = rows;
  } else {
    const parts: Record<string, number[]> = {
      importMs: [],
      schemaMs: [],
      firstWriteMs: [],
      totalMs: [],
    };
    for (let i = 0; i < runs; i += 1) {
      const one = await sample(["child-first", "--dist", dist]);
      for (const key of Object.keys(parts)) (parts[key] as number[]).push(one[key] as number);
    }
    out.medianMs = Object.fromEntries(
      Object.entries(parts).map(([key, list]) => [key, Math.round(median(list) * 100) / 100]),
    );
  }
  const file = argument("--json", "");
  if (file !== "") {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  }
  console.log(JSON.stringify(out));
}
