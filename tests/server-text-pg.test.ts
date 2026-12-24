/**
 * The postgres.js adapter reads the server's text and makes no `Buffer` per cell.
 *
 * One row holds every kind of value the client decodes. Each read path returns it as the same
 * wire text, and every cell is a string or `null` before the adapter converts the result.
 *
 * `bun run db:up`, then `REQUIRE_DOCKER=1 bun test tests/server-text-pg.test.ts`.
 */

import { expect } from "bun:test";

import { open } from "../src/adapters/pg/postgresjs.js";
import type { ExecuteResult, Statement, WireValue } from "../src/contracts/driver.js";
import { named } from "../src/runtime/pg/named.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { repoRoot } from "../scripts/root.js";

const gate = await loadPostgresGate();

/** Each column: its name, its type, the SQL literal stored, and the wire text every read gives. */
const COLUMNS: readonly (readonly [string, string, string, WireValue])[] = [
  ["id", "int4", "1", "1"],
  ["small", "int2", "-32768", "-32768"],
  ["big", "int8", "9223372036854775807", "9223372036854775807"],
  ["ratio", "float8", "0.1", "0.1"],
  ["exact", "numeric", "12345678901234567890.000100", "12345678901234567890.000100"],
  ["yes", "boolean", "true", "t"],
  ["no", "boolean", "false", "f"],
  ["nothing", "text", "null", null],
  ["empty", "text", "''", ""],
  ["words", "text", "'héllo שלום 漢字 🎉'", "héllo שלום 漢字 🎉"],
  ["lines", "text", "E'a\\tb\\nc\\\\d\"e'", 'a\tb\nc\\d"e'],
  ["bytes", "bytea", "'\\x00ff80c3'", "\\x00ff80c3"],
  ["no_bytes", "bytea", "'\\x'", "\\x"],
  ["doc", "json", `'{"b": 1,  "a": "é"}'`, '{"b": 1,  "a": "é"}'],
  ["binary_doc", "jsonb", `'{"b": [true, null], "a": 1}'`, '{"a": 1, "b": [true, null]}'],
  ["day", "date", "'2024-02-29'", "2024-02-29"],
  ["local", "timestamp", "'2024-02-29 13:14:15.123456'", "2024-02-29 13:14:15.123456"],
  ["moment", "timestamptz", "'2024-02-29 13:14:15+00'", "2024-02-29 13:14:15+00"],
  ["span", "interval", "'1 day 02:03:04'", "1 day 02:03:04"],
  ["uid", "uuid", "'01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c31'", "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c31"],
  ["mood", "mood", "'happy'", "happy"],
  ["moods", "mood[]", "'{happy,sad,NULL}'", "{happy,sad,NULL}"],
  ["ints", "int4[]", "'{1,NULL,-3}'", "{1,NULL,-3}"],
  ["texts", "text[]", `'{"a b",NULL,"",é,"q\\"q"}'`, '{"a b",NULL,"",é,"q\\"q"}'],
  ["flags", "boolean[]", "'{t,f}'", "{t,f}"],
  ["nums", "numeric[]", "'{1.50,NaN}'", "{1.50,NaN}"],
  ["docs", "jsonb[]", `array['{"a":1}'::jsonb]`, '{"{\\"a\\": 1}"}'],
  ["grid", "int4[]", "'{{1,2},{3,4}}'", "{{1,2},{3,4}}"],
  ["uids", "uuid[]", "'{}'", "{}"],
];

const ROW = COLUMNS.map(([, , , wire]) => wire);
const READ = "select * from every_type where id = $1";

type Unit = (
  statements: readonly Statement[],
  options: undefined,
  commit: boolean,
) => Promise<readonly ExecuteResult[]>;

async function withRow(run: (url: string) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    const admin = openPostgres(database.url);
    try {
      await admin.unsafe("create type mood as enum ('happy', 'sad')");
      const columns = COLUMNS.map(([name, type]) => `"${name}" ${type}`);
      await admin.unsafe(`create table every_type (${columns.join(", ")})`);
      const values = COLUMNS.map(([, , literal]) => literal);
      await admin.unsafe(`insert into every_type values (${values.join(", ")})`);
    } finally {
      await admin.end({ timeout: 5 });
    }
    await run(database.url);
  } finally {
    await database.close();
  }
}

postgresTest(
  gate,
  "a pool call, a named call, a transaction, and a batch give the same wire text",
  async () => {
    await withRow(async (url) => {
      const unnamed = open({ url, max: 2, searchPath: "public" });
      const prepared = open({ url, max: 2, prepared: named() });
      try {
        // Several runs: the driver compiles a row reader after the first few.
        for (let run = 0; run < 4; run += 1) {
          expect((await unnamed.execute(READ, ["1"])).rows).toEqual([ROW]);
          expect((await unnamed.execute("select * from every_type")).rows).toEqual([ROW]);
          expect((await unnamed.execute(READ, ["1"], { timeout: 5_000 })).rows).toEqual([ROW]);
          expect((await prepared.execute(READ, ["1"])).rows).toEqual([ROW]);
        }
        const reserved = await unnamed.reserve!();
        try {
          await reserved.execute("BEGIN");
          expect((await reserved.execute(READ, ["1"])).rows).toEqual([ROW]);
          await reserved.execute("COMMIT");
          const unit = Reflect.get(reserved, Symbol.for("okmodel.unit")) as Unit;
          const sent = await unit(
            [
              { text: "BEGIN", params: [] },
              { text: READ, params: ["1"] },
            ],
            undefined,
            true,
          );
          expect(sent[1]?.rows).toEqual([ROW]);
        } finally {
          await reserved.release();
        }
        const [batched] = await unnamed.batch!([{ text: READ, params: ["1"] }]);
        expect(batched?.rows).toEqual([ROW]);
        const streamed: (readonly WireValue[])[] = [];
        for await (const chunk of unnamed.stream!(READ, ["1"])) streamed.push(...chunk);
        expect(streamed).toEqual([ROW]);
        // A leading U+FEFF is part of the stored value.
        expect((await unnamed.execute("select U&'\\FEFFa'")).rows).toEqual([["\uFEFFa"]]);
      } finally {
        await unnamed.close();
        await prepared.close();
      }
    });
  },
  30_000,
);

postgresTest(
  gate,
  "every cell is a string or null before the result is converted",
  async () => {
    await withRow(async (url) => {
      const proc = Bun.spawn(["bun", "tests/server-text.worker.ts", url], {
        cwd: repoRoot(),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      const report = JSON.parse(stdout) as Record<string, { calls: number; cells: string[] }>;
      expect(Object.keys(report)).toEqual([
        "pool",
        "simple",
        "watched",
        "named",
        "transaction",
        "unit",
        "batch",
        "stream",
      ]);
      for (const [path, { calls, cells }] of Object.entries(report)) {
        expect({ path, converted: calls > 0, cells }).toEqual({
          path,
          converted: true,
          cells: ["null", "string"],
        });
      }
    });
  },
  30_000,
);
