/**
 * `prepared: named()` on Bun.sql.
 *
 * With `prepare: true` Bun.sql returns `int4`, `numeric`, `float4`, `float8`,
 * `bool`, `bytea`, `timestamptz`, and `int4[]` cells in binary from a
 * parameterized query, and stores a `jsonb` parameter as a JSON string.
 * okmodel reads text, so a call is named only when its statement is proven
 * safe (`tests/bunsql-named-pg.test.ts`). The unnamed protocol reads and
 * writes every type below.
 */

import { expect, test } from "bun:test";

import { withClient } from "../packages/harness/src/client-matrix.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { named as namedValue } from "../src/runtime/pg/named.js";
import {
  bigint,
  boolean,
  bytea,
  date,
  double,
  integer,
  jsonb,
  numeric,
  real,
  schema,
  smallint,
  table,
  text,
  timestamptz,
  uuid,
} from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/bun.js";
import { topology } from "../src/runtime/pg/topology.js";

const named = schema({ tables: [table("t", { id: text().primaryKey() })] });

async function refusal(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

test("connect() with prepared: named() opens no socket and closes cleanly", async () => {
  const db = connect("postgres://okm:okm@127.0.0.1:1/okm", {
    schema: named,
    prepared: namedValue(),
  });
  expect(await db.statements()).toEqual({
    mode: "named",
    breaker: "closed",
    routed: { named: 0, unnamed: 0, fallback: 0 },
    unnamedBecause: {},
  });
  await db.close();
});

test("a primary and replicas with prepared: named() reject with OKM1120", async () => {
  const error = await refusal(() =>
    connect(topology({ primary: primaryUrl(), replicas: [] }), {
      schema: named,
      prepared: namedValue(),
    }),
  );
  expect(error).toMatchObject({ code: "OKM1120", kind: "invalid" });
  expect(String((error as Error).message)).toContain("primary and replicas");
});

const gate = await loadPostgresGate();

postgresTest(gate, 'an omitted prepared connects, and "unnamed" is OKM1120', async () => {
  const db = connect(primaryUrl(), { schema: named });
  try {
    await db.connected;
  } finally {
    await db.close();
  }
  let refused: unknown;
  try {
    await connect(primaryUrl(), { schema: named, prepared: "unnamed" as never }).connected;
  } catch (error) {
    refused = error;
  }
  expect(refused).toMatchObject({ code: "OKM1120" });
});

type Case = { readonly title: string; readonly column: () => never; readonly value: unknown };

const cases = [
  { title: "int2", column: smallint, value: -7 },
  { title: "int4", column: integer, value: -13 },
  { title: "int8", column: bigint, value: "9007199254740993" },
  { title: "numeric", column: numeric, value: "12345.6789" },
  { title: "float4", column: real, value: 1.5 },
  { title: "float8", column: double, value: 2.5 },
  { title: "bool", column: boolean, value: true },
  { title: "text", column: text, value: "hello" },
  { title: "uuid", column: uuid, value: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f" },
  {
    title: "timestamptz",
    column: () => timestamptz({ mode: "date" }),
    value: new Date("2026-01-02T03:04:05.123Z"),
  },
  { title: "date", column: () => date({ mode: "iso" }), value: "2026-01-02" },
  { title: "jsonb", column: jsonb, value: { a: [1, 2], b: "x" } },
  { title: "bytea", column: bytea, value: new Uint8Array([1, 2, 255]) },
  { title: "integer[]", column: () => integer().array(), value: [1, -2, 3] },
  { title: "text[]", column: () => text().array(), value: ["a", "b c"] },
] as unknown as readonly Case[];

for (const item of cases) {
  postgresTest(
    gate,
    `Bun.sql unnamed writes a ${item.title} parameter and reads it back`,
    async () => {
      const app = schema({
        casing: "snake",
        tables: [table("cells", { id: text().primaryKey(), v: item.column() as never })],
      });
      await withClient(
        "Bun.sql",
        app,
        async (db) => {
          const cells = db.cells as unknown as {
            insert(rows: unknown): Promise<unknown>;
            find(query: unknown): { all(reason: string): Promise<unknown> };
          };
          await cells.insert([{ id: "k", v: item.value }]);
          const rows = await cells.find({ where: { id: "k" }, select: ["v"] }).all("one row");
          expect(rows).toEqual([{ v: item.value }]);
        },
        {},
      );
    },
  );
}
