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
 * Part three hands the adapter a value that is not wire text, the way a raw lane or a custom
 * caller could, and expects what `main` did: postgres.js described the statement first and the
 * type the server named picked the serializer. A statement whose parameters are all strings or
 * null declares them `unknown` and runs in one round trip. A statement that carries any other
 * value kind declares nothing and describes first, so a value means what it always meant.
 *
 * `bun run db:up`, then `REQUIRE_DOCKER=1 bun test tests/param-parity-pg.test.ts`.
 */

import { expect } from "bun:test";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { inList, schema, t, table, sql as sqlText } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { named } from "../src/runtime/pg/named.js";
import { KIND, type Kind } from "./helpers/param-kinds.js";
import { startWireCounter } from "./helpers/wire-counter.js";
import {
  createIsolatedDatabase,
  openPostgres as openAdmin,
} from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { loadStringsOff, stringsTest } from "../packages/harness/src/strings-off.js";

const gate = await loadPostgresGate();
const stringsOff = await loadStringsOff(gate);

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
  stringsTest(
    gate,
    stringsOff,
    scs,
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
  size: t.domain("pc_pos", t.integer(), sqlText`VALUE > 0`).nullable(),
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

/**
 * What `main` did with one kind on one column type: the text it sent (`null` when it sent nothing),
 * then the stored value read back as text, or the start of the error. The same on every mode, with
 * and without the cast. Recorded on `main`, where the same file passes.
 */
type Outcome = {
  readonly kind: Kind;
  readonly type: string;
  readonly sent: readonly (string | null)[] | null;
  readonly stored?: string | null;
  readonly error?: string;
};

const OUTCOMES: readonly Outcome[] = [
  { kind: KIND.int, type: "integer", sent: ["42"], stored: "42" },
  { kind: KIND.int, type: "bigint", sent: ["42"], stored: "42" },
  { kind: KIND.int, type: "numeric", sent: ["42"], stored: "42" },
  { kind: KIND.int, type: "double precision", sent: ["42"], stored: "42" },
  { kind: KIND.int, type: "text", sent: ["42"], stored: "42" },
  { kind: KIND.negativeZero, type: "integer", sent: ["0"], stored: "0" },
  { kind: KIND.float, type: "numeric", sent: ["1.5"], stored: "1.5" },
  { kind: KIND.float, type: "double precision", sent: ["1.5"], stored: "1.5" },
  { kind: KIND.float, type: "text", sent: ["1.5"], stored: "1.5" },
  {
    kind: KIND.sum,
    type: "double precision",
    sent: ["0.30000000000000004"],
    stored: "0.30000000000000004",
  },
  { kind: KIND.big, type: "numeric", sent: ["1e+21"], stored: "1000000000000000000000" },
  { kind: KIND.big, type: "text", sent: ["1e+21"], stored: "1e+21" },
  { kind: KIND.nan, type: "double precision", sent: ["NaN"], stored: "NaN" },
  { kind: KIND.bigint, type: "bigint", sent: ["9007199254740993"], stored: "9007199254740993" },
  { kind: KIND.bigint, type: "numeric", sent: ["9007199254740993"], stored: "9007199254740993" },
  { kind: KIND.bigint, type: "text", sent: ["9007199254740993"], stored: "9007199254740993" },
  { kind: KIND.yes, type: "boolean", sent: ["true"], stored: "true" },
  { kind: KIND.yes, type: "text", sent: ["true"], stored: "true" },
  { kind: KIND.no, type: "boolean", sent: ["false"], stored: "false" },
  {
    kind: KIND.date,
    type: "timestamptz",
    sent: ["Thu Feb 29 2024 23:59:59 GMT+0000 (Coordinated Universal Time)"],
    error: "invalid input syntax for type timestamp with time zone",
  },
  {
    kind: KIND.date,
    type: "timestamp",
    sent: ["Thu Feb 29 2024 23:59:59 GMT+0000 (Coordinated Universal Time)"],
    error: "invalid input syntax for type timestamp",
  },
  {
    kind: KIND.date,
    type: "date",
    sent: ["Thu Feb 29 2024 23:59:59 GMT+0000 (Coordinated Universal Time)"],
    error: "invalid input syntax for type date",
  },
  {
    kind: KIND.date,
    type: "text",
    sent: ["2024-02-29T23:59:59.123Z"],
    stored: "2024-02-29T23:59:59.123Z",
  },
  {
    kind: KIND.badDate,
    type: "timestamptz",
    sent: ["Invalid Date"],
    error: "invalid input syntax for type timestamp with time zone",
  },
  { kind: KIND.badDate, type: "text", sent: null, error: "Invalid Date" },
  // Older bug, on `main` as well and not fixed here: `String` of a `Uint8Array` is its decimal list,
  // so a bytea column holds the bytes of the text "222,173,0,39", and a `Buffer` is read as UTF-8
  // text that holds a NUL. A typed bytea value is `\x` hex text and never takes this path.
  {
    kind: KIND.bytes,
    type: "bytea",
    sent: ["222,173,0,39"],
    stored: "\\x3232322c3137332c302c3339",
  },
  { kind: KIND.bytes, type: "text", sent: ["222,173,0,39"], stored: "222,173,0,39" },
  {
    kind: KIND.buffer,
    type: "bytea",
    sent: ["\u07ad\u0000'"],
    error: 'invalid byte sequence for encoding "UTF8"',
  },
  {
    kind: KIND.buffer,
    type: "text",
    sent: ["\u07ad\u0000'"],
    error: 'invalid byte sequence for encoding "UTF8"',
  },
  {
    kind: KIND.object,
    type: "jsonb",
    sent: ["[object Object]"],
    error: "invalid input syntax for type json",
  },
  {
    kind: KIND.object,
    type: "json",
    sent: ["[object Object]"],
    error: "invalid input syntax for type json",
  },
  { kind: KIND.object, type: "text", sent: ['{"a":1,"b":"it\'s"}'], stored: '{"a":1,"b":"it\'s"}' },
  { kind: KIND.numbers, type: "integer[]", sent: ["1,2,3"], error: "malformed array literal" },
  { kind: KIND.numbers, type: "numeric[]", sent: ["1,2,3"], error: "malformed array literal" },
  { kind: KIND.numbers, type: "text[]", sent: ["1,2,3"], error: "malformed array literal" },
  { kind: KIND.numbers, type: "text", sent: ['{"1","2","3"}'], stored: '{"1","2","3"}' },
  {
    kind: KIND.strings,
    type: "text[]",
    sent: ["a,b\"c,d,e,{f},it's"],
    error: "malformed array literal",
  },
  {
    kind: KIND.strings,
    type: "text",
    sent: ['{"a","b\\"c","d,e","{f}","it\'s"}'],
    stored: '{"a","b\\"c","d,e","{f}","it\'s"}',
  },
  { kind: KIND.empty, type: "integer[]", sent: [""], error: "malformed array literal" },
  { kind: KIND.empty, type: "text[]", sent: [""], error: "malformed array literal" },
  { kind: KIND.nothing, type: "integer", sent: [null], stored: null },
  { kind: KIND.nothing, type: "jsonb", sent: [null], stored: null },
  { kind: KIND.missing, type: "integer", sent: null, error: "UNDEFINED_VALUE" },
  { kind: KIND.missing, type: "text", sent: null, error: "UNDEFINED_VALUE" },
  { kind: KIND.text, type: "text", sent: ["x"], stored: "x" },
];

const isWire = (value: unknown): boolean => value === null || typeof value === "string";

const MODES = [
  { name: "unnamed", prepared: false, tx: false },
  { name: "named()", prepared: true, tx: false },
  { name: "unnamed, in tx()", prepared: false, tx: true },
  { name: "named(), in tx()", prepared: true, tx: true },
] as const;

for (const mode of MODES) {
  postgresTest(
    gate,
    `a value that is not wire text means what it meant on main, postgres.js ${mode.name}`,
    async () => {
      const database = await createIsolatedDatabase();
      const admin = openAdmin(database.url);
      const relay = await startWireCounter(database.url);
      const pool = openPostgres({
        url: relay.url,
        max: 1,
        ...(mode.prepared ? { prepared: named() } : {}),
      });
      const seen: unknown[] = [];
      try {
        // The pool loads its type list once, before its first statement whose parameters all carry a type.
        await pool.execute("select $1::text", ["warm"]);
        for (const outcome of OUTCOMES) {
          const table = `pk_${outcome.type.replace(/[^a-z0-9]+/g, "_")}`;
          await admin.unsafe(
            `create table if not exists ${table} (id serial primary key, v ${outcome.type})`,
          );
          for (const cast of [false, true]) {
            await admin.unsafe(`truncate ${table}`);
            const sql = `insert into ${table} (v) values ($1${cast ? `::${outcome.type}` : ""}) returning v::text as v`;
            const connection = mode.tx ? await pool.reserve?.() : undefined;
            let stored: string | null | undefined;
            let error: string | undefined;
            try {
              if (connection !== undefined) await connection.execute("begin");
              relay.reset();
              const result = await (connection ?? pool).execute(sql, [
                outcome.kind.value(),
              ] as never);
              stored = (result.rows[0]?.[0] as string | null | undefined) ?? null;
              if (connection !== undefined) await connection.execute("commit");
            } catch (caught) {
              const failure = caught as { code?: string; message?: string };
              error = `${failure.code ?? ""} ${failure.message ?? String(caught)}`.trim();
              if (connection !== undefined)
                await connection.execute("rollback").catch(() => undefined);
            } finally {
              await connection?.release();
            }
            const label = `${mode.name}: ${outcome.kind.name} -> ${outcome.type}${cast ? ", cast" : ""}`;
            const bound =
              relay
                .binds()
                .at(-1)
                ?.map((item) => item.value) ?? null;
            // What the server stored, or the start of what it refused.
            if (outcome.error === undefined) {
              expect({ label, error, stored }).toEqual({
                label,
                error: undefined,
                stored: outcome.stored,
              });
            } else {
              expect({ label, stored, refused: error?.includes(outcome.error) }).toEqual({
                label,
                stored: undefined,
                refused: true,
              });
            }
            // What the wire carried.
            expect({ label, bound }).toEqual({
              label,
              bound: outcome.sent === null ? null : [...outcome.sent],
            });
            // What the statement declared. Unnamed statements are the ones this adapter may type:
            // all text or null declares `unknown` and is one round trip, and anything else declares
            // nothing and describes first. A named statement describes once and caches.
            const declared = relay.parses().at(-1)?.oids ?? null;
            const wire = isWire(outcome.kind.value());
            if (!mode.prepared && !mode.tx && outcome.sent !== null) {
              expect({ label, declared, trips: relay.count().roundTrips }).toEqual({
                label,
                declared: wire ? [705] : [0],
                trips: wire ? 1 : 2,
              });
            }
            seen.push(label);
          }
        }
        expect(seen.length).toBe(OUTCOMES.length * 2);
      } finally {
        await pool.close();
        await relay.close();
        await admin.end({ timeout: 5 });
        await database.close();
      }
    },
    60_000,
  );
}
