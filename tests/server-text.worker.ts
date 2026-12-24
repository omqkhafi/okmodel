/**
 * Runs the postgres.js adapter's read paths and reports what reached `resultFrom` and `rowsFrom`.
 *
 * `mock.module` replaces the loader for this process only. The parent is
 * `tests/server-text-pg.test.ts`.
 */

import { mock } from "bun:test";

import type { DriverConnection, ExecuteResult, Statement } from "../src/contracts/driver.js";

const url = process.argv[2] ?? "";
/** What each cell was before conversion: `string`, `null`, or the name of anything else. */
const seen = new Set<string>();

function look(value: unknown): void {
  for (const row of value as readonly (readonly unknown[])[]) {
    // A message of several statements answers with one result set for each.
    if ("command" in row) {
      look(row);
      continue;
    }
    for (const cell of row) {
      seen.add(
        cell === null
          ? "null"
          : typeof cell === "object"
            ? (cell.constructor?.name ?? "object")
            : typeof cell,
      );
    }
  }
}

const real = { ...(await import("../src/adapters/pg/result.js")) };
let calls = 0;
void mock.module("../src/adapters/pg/result.ts", () => ({
  ...real,
  resultFrom: (...args: Parameters<typeof real.resultFrom>) => {
    calls += 1;
    look(args[0]);
    return real.resultFrom(...args);
  },
  rowsFrom: (value: unknown) => {
    calls += 1;
    look(value);
    return real.rowsFrom(value);
  },
}));

const { open } = await import("../src/adapters/pg/postgresjs.js");
const { named } = await import("../src/runtime/pg/named.js");

type Unit = (
  statements: readonly Statement[],
  options: undefined,
  commit: boolean,
) => Promise<readonly ExecuteResult[]>;

const text = "select * from every_type where id = $1";
const report: Record<string, { calls: number; cells: string[] }> = {};

async function note(name: string, run: () => Promise<unknown>): Promise<void> {
  seen.clear();
  calls = 0;
  await run();
  report[name] = { calls, cells: [...seen].sort() };
}

const unnamed = open({ url, max: 2 });
const prepared = open({ url, max: 2, prepared: named() });
try {
  await note("pool", () => unnamed.execute(text, ["1"]));
  await note("simple", () => unnamed.execute("select * from every_type"));
  await note("watched", () => unnamed.execute(text, ["1"], { timeout: 5_000 }));
  // Twice: the second run binds the cached statement.
  await note("named", async () => {
    await prepared.execute(text, ["1"]);
    await prepared.execute(text, ["1"]);
  });
  const reserved: DriverConnection = await unnamed.reserve!();
  try {
    await note("transaction", () => reserved.execute(text, ["1"]));
    const unit = Reflect.get(reserved, Symbol.for("okmodel.unit")) as Unit;
    await note("unit", () => unit([{ text, params: ["1"] }], undefined, false));
  } finally {
    await reserved.release();
  }
  await note("batch", () => unnamed.batch!([{ text, params: ["1"] }]));
  await note("stream", async () => {
    for await (const chunk of unnamed.stream!(text, ["1"])) void chunk;
  });
} finally {
  await unnamed.close();
  await prepared.close();
}
console.log(JSON.stringify(report));
