/**
 * A parameter reaches the server as the same text on every path, for every type.
 *
 * Part one sends each wire text through the postgres.js adapter, with and without a cast in the
 * SQL and with `standard_conforming_strings` on and off. The stored value, read back as text, is
 * the same each time and is the value the test expects. The expected values were written from
 * `main`, where postgres.js described every statement first, and the same file passes there: a
 * parameter typed `unknown` is read by the server as it read an untyped one.
 *
 * Part two stores the same values through the typed client on each adapter and reads them back:
 * the client's own array literals (quotes, backslashes, commas, braces, unicode, empty strings,
 * the word NULL, a rank of two), jsonb, bytea, an enum, a domain, and an `inList` of awkward text.
 *
 * `bun run db:up`, then `REQUIRE_DOCKER=1 bun test tests/param-parity-pg.test.ts`.
 */

import { expect } from "bun:test";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { inList, schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import {
  createIsolatedDatabase,
  openPostgres as openAdmin,
} from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";

const gate = await loadPostgresGate();

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const AWKWARD = [
  'a"b',
  "c\\d",
  "e,f",
  "{g}",
  "ünï 日本 😀",
  "",
  "NULL",
  " lead",
  "trail ",
  "it's",
  "back\\\\slash",
  "tab\there",
];

/** The array literal Postgres reads as {@link AWKWARD}, and prints back. */
const AWKWARD_LITERAL =
  '{"a\\"b","c\\\\d","e,f","{g}","ünï 日本 😀","","NULL"," lead","trail ",it\'s,"back\\\\\\\\slash","tab\there"}';

type Case = {
  readonly name: string;
  /** SQL type of the column. */
  readonly type: string;
  /** Wire text, or `null` for SQL NULL. */
  readonly value: string | null;
  /** The stored value read as text. */
  readonly stored: string | null;
};

const CASES: readonly Case[] = [
  { name: "int", type: "integer", value: "2147483647", stored: "2147483647" },
  { name: "negative int", type: "integer", value: "-1", stored: "-1" },
  { name: "bigint", type: "bigint", value: "9223372036854775807", stored: "9223372036854775807" },
  { name: "smallint", type: "smallint", value: "-32768", stored: "-32768" },
  { name: "text with quotes", type: "text", value: `a'b"c''d`, stored: `a'b"c''d` },
  { name: "text with backslashes", type: "text", value: "a\\b\\\\c\\n", stored: "a\\b\\\\c\\n" },
  { name: "text with commas and braces", type: "text", value: "{a,b},{c}", stored: "{a,b},{c}" },
  { name: "text with unicode", type: "text", value: "ünï 日本 😀 ́", stored: "ünï 日本 😀 ́" },
  { name: "empty text", type: "text", value: "", stored: "" },
  { name: "the text NULL", type: "text", value: "NULL", stored: "NULL" },
  {
    name: "uuid",
    type: "uuid",
    value: "0190c5a8-f0e7-7c3a-9b2d-6e4f1a0b9c8d",
    stored: "0190c5a8-f0e7-7c3a-9b2d-6e4f1a0b9c8d",
  },
  { name: "bool true", type: "boolean", value: "t", stored: "true" },
  { name: "bool false", type: "boolean", value: "false", stored: "false" },
  {
    name: "timestamptz",
    type: "timestamptz",
    value: "2024-02-29T23:59:59.123456Z",
    stored: "2024-02-29 23:59:59.123456+00",
  },
  { name: "date", type: "date", value: "2024-02-29", stored: "2024-02-29" },
  { name: "numeric", type: "numeric", value: "12345.6789000", stored: "12345.6789000" },
  { name: "double", type: "double precision", value: "0.1", stored: "0.1" },
  { name: "bytea", type: "bytea", value: "\\xdeadbeef", stored: "\\xdeadbeef" },
  { name: "enum", type: "pt_mood", value: "it's ok", stored: "it's ok" },
  { name: "domain", type: "pt_pos", value: "42", stored: "42" },
  {
    name: "json",
    type: "json",
    value: '{"a": [1, 2, {"b": null}]}',
    stored: '{"a": [1, 2, {"b": null}]}',
  },
  {
    name: "jsonb",
    type: "jsonb",
    value: '{"a": [1, 2, {"b": null}], "s": "q\\"\\\\"}',
    stored: '{"a": [1, 2, {"b": null}], "s": "q\\"\\\\"}',
  },
  { name: "empty int array", type: "integer[]", value: "{}", stored: "{}" },
  { name: "int array", type: "integer[]", value: "{1,2,3}", stored: "{1,2,3}" },
  {
    name: "int array with NULL elements",
    type: "integer[]",
    value: "{1,NULL,3}",
    stored: "{1,NULL,3}",
  },
  {
    name: "two-dimensional int array",
    type: "integer[]",
    value: "{{1,2},{3,4}}",
    stored: "{{1,2},{3,4}}",
  },
  {
    name: "bigint array",
    type: "bigint[]",
    value: "{9223372036854775807,-1}",
    stored: "{9223372036854775807,-1}",
  },
  {
    name: "text array, awkward elements",
    type: "text[]",
    value: AWKWARD_LITERAL.replace("it's,", '"it\'s",'),
    stored: AWKWARD_LITERAL,
  },
  {
    name: "text array with NULL element",
    type: "text[]",
    value: '{"NULL",NULL,a}',
    stored: '{"NULL",NULL,a}',
  },
  { name: "empty text array", type: "text[]", value: "{}", stored: "{}" },
  {
    name: "uuid array",
    type: "uuid[]",
    value: "{0190c5a8-f0e7-7c3a-9b2d-6e4f1a0b9c8d}",
    stored: "{0190c5a8-f0e7-7c3a-9b2d-6e4f1a0b9c8d}",
  },
  { name: "boolean array", type: "boolean[]", value: "{t,f}", stored: "{t,f}" },
  { name: "numeric array", type: "numeric[]", value: "{1.50,2}", stored: "{1.50,2}" },
  {
    name: "timestamptz array",
    type: "timestamptz[]",
    value: '{"2024-02-29T23:59:59Z"}',
    stored: '{"2024-02-29 23:59:59+00"}',
  },
  { name: "bytea array", type: "bytea[]", value: '{"\\\\xdead"}', stored: '{"\\\\xdead"}' },
  {
    name: "enum array",
    type: "pt_mood[]",
    value: '{"it\'s ok",fine}',
    stored: '{"it\'s ok",fine}',
  },
  { name: "jsonb array", type: "jsonb[]", value: '{"{\\"a\\": 1}"}', stored: '{"{\\"a\\": 1}"}' },
  { name: "NULL", type: "text", value: null, stored: null },
  { name: "NULL int array", type: "integer[]", value: null, stored: null },
];

async function adminRows(
  admin: ReturnType<typeof openAdmin>,
  sql: string,
): Promise<Record<string, string | null>[]> {
  return (await admin.unsafe(sql)) as unknown as Record<string, string | null>[];
}

for (const scs of ["on", "off"] as const) {
  postgresTest(
    gate,
    `a parameter is stored as the text the server expects, with and without a cast, standard_conforming_strings ${scs}`,
    async () => {
      const database = await createIsolatedDatabase();
      const admin = openAdmin(database.url);
      const pool = openPostgres({ url: database.url, max: 1 });
      try {
        await admin.unsafe(
          "create type pt_mood as enum ('it''s ok', 'fine'); create domain pt_pos as integer check (value > 0)",
        );
        await pool.execute(`set standard_conforming_strings = ${scs}`, []);
        for (const item of CASES) {
          await admin.unsafe(`create table pt (id integer primary key, v ${item.type})`);
          try {
            const bare = "insert into pt (id, v) values ($1::integer, $2)";
            const cast = `insert into pt (id, v) values ($1::integer, $2::${item.type})`;
            await pool.execute(bare, ["1", item.value]);
            await pool.execute(cast, ["2", item.value]);
            const rows = await adminRows(admin, "select id, v::text as v from pt order by id");
            expect({ case: item.name, stored: rows.map((row) => row.v) }).toEqual({
              case: item.name,
              stored: [item.stored, item.stored],
            });
          } finally {
            await admin.unsafe("drop table pt");
          }
        }
      } finally {
        await pool.close();
        await admin.end({ timeout: 5 });
        await database.close();
      }
    },
    60_000,
  );
}

const cells = table("pc_cells", {
  id: t.text().primaryKey(),
  words: t.text().array().nullable(),
  grid: t.integer().array({ dims: 2 }).nullable(),
  ids: t.uuid().array().nullable(),
  when: t.timestamptz({ mode: "date" }).nullable(),
  amount: t.numeric().nullable(),
  big: t.bigint().nullable(),
  yes: t.boolean().nullable(),
  raw: t.bytea().nullable(),
  doc: t.jsonb().nullable(),
  mood: t.enum("pc_mood", ["it's ok", "fine"]).nullable(),
  size: t.domain("pc_pos", t.integer(), "VALUE > 0").nullable(),
});
const app = schema({ casing: "snake", tables: [cells] });

type Db = {
  pc_cells: {
    insert(row: object): Promise<unknown>;
    one(query: object): Promise<Record<string, unknown> | null>;
    find(query: object): Promise<Record<string, unknown>[]>;
  };
  connected: Promise<unknown>;
  close(): Promise<void>;
};

const ADAPTERS: readonly {
  name: string;
  open: (config: { url: string; max: number }) => DriverPool;
  connect: (pool: DriverPool, options: object) => unknown;
}[] = [
  { name: "postgresjs", open: openPostgres, connect: connectPostgres as never },
  { name: "pg", open: openPg, connect: connectPg as never },
  { name: "bun", open: openBun, connect: connectBun as never },
];

const ROW = {
  id: "full",
  words: AWKWARD,
  grid: [
    [1, 2],
    [3, 4],
  ],
  ids: ["0190c5a8-f0e7-7c3a-9b2d-6e4f1a0b9c8d"],
  when: new Date("2024-02-29T23:59:59.123Z"),
  amount: "12345.6789000",
  big: "9223372036854775807",
  yes: true,
  raw: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
  doc: { a: [1, 2, { b: null }], s: 'q"\\' },
  mood: "it's ok",
  size: 42,
};

for (const adapter of ADAPTERS) {
  postgresTest(
    gate,
    `${adapter.name}: the typed client stores awkward values as the server's own text and reads them back`,
    async () => {
      const database = await createIsolatedDatabase();
      const admin = openAdmin(database.url);
      const pool = adapter.open({ url: database.url, max: 1 });
      try {
        for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
        const db = adapter.connect(pool, { schema: app }) as Db;
        await db.connected;
        await db.pc_cells.insert(ROW);
        const [stored] = await adminRows(
          admin,
          `select words::text as words, grid::text as grid, ids::text as ids,
                  "when" at time zone 'UTC' as "when", amount::text as amount, big::text as big,
                  yes::text as yes, raw::text as raw, doc::text as doc, mood::text as mood, size::text as size
             from pc_cells`,
        );
        expect(stored?.words).toBe(AWKWARD_LITERAL);
        expect(stored).toMatchObject({
          grid: "{{1,2},{3,4}}",
          ids: "{0190c5a8-f0e7-7c3a-9b2d-6e4f1a0b9c8d}",
          amount: "12345.6789000",
          big: "9223372036854775807",
          yes: "true",
          raw: "\\xdeadbeef",
          mood: "it's ok",
          size: "42",
        });
        expect(JSON.parse(stored?.doc as string)).toEqual(ROW.doc);
        const read = await db.pc_cells.one({ where: { id: "full" } });
        expect(read).toEqual(ROW as never);
        // A list of awkward text on a plain column is one text array parameter.
        for (const word of AWKWARD) {
          await db.pc_cells.insert({ id: word, words: [word] });
        }
        const found = await db.pc_cells.find({ where: { id: inList(AWKWARD) }, limit: 50 });
        expect(found.map((row) => row.id as string).sort(byText)).toEqual(
          [...AWKWARD].sort(byText),
        );
        await db.close();
      } finally {
        await pool.close();
        await admin.end({ timeout: 5 });
        await database.close();
      }
    },
    60_000,
  );
}
