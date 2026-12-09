/**
 * What the fragment and typed raw lanes hand a driver.
 *
 * `WireValue` is `string | null`, and the postgres.js adapter types the parameters of an unnamed
 * statement as `unknown` only when every one is text or null (`param-parity-pg.test.ts`). This file
 * asks which lane could hand it anything else, for every kind of JS value, on a pool that records
 * what it is given and needs no server.
 *
 * - `fragment` turns a number, a boolean, a bigint and a valid `Date` into text when it is written,
 *   writes null as the SQL word, and refuses every other kind (OKM1125). Only text reaches a driver.
 * - Typed `raw` encodes each parameter with the codec of its locked type. A value the codec does
 *   not accept is refused before the driver. Three cells pass a value through unchanged: a number,
 *   negative zero and a bigint given to a `bigint` parameter, in a schema that reads bigint as a number.
 */

import { afterEach, expect, test } from "bun:test";

import type { DriverPool } from "../src/contracts/driver.js";
import { fragment, raw, registerRawLock, schema, t, table } from "../src/dialects/pg/index.js";
import { rawStatementKey } from "../src/dialects/pg/raw-key.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { KIND } from "./helpers/param-kinds.js";

const app = schema({
  casing: "snake",
  tables: [table("tasks", { id: t.integer().primaryKey(), title: t.text() })],
});

const TYPES = [
  "integer",
  "text",
  "bigint",
  "numeric",
  "boolean",
  "timestamptz",
  "bytea",
  "jsonb",
  "integer[]",
  "text[]",
] as const;

const sqlFor = (type: string): string => `select id from tasks where title = $1 /* ${type} */`;

function lock(): object {
  const statements: Record<string, object> = {};
  for (const type of TYPES) {
    statements[rawStatementKey(sqlFor(type))] = {
      sql: sqlFor(type),
      kind: "read",
      params: [{ pgType: type }],
      columns: [{ name: "id", pgType: "integer", nullable: false }],
    };
  }
  return { version: 1, dialect: "postgres", catalogHash: "h", statements };
}

type Seen = { text: string; params: readonly unknown[] | undefined };

async function open() {
  const calls: Seen[] = [];
  const pool: DriverPool = {
    capabilities: { transactions: "none", stream: false, listen: false, cancel: false },
    stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
    close: () => Promise.resolve(),
    execute(text, params) {
      calls.push({ text, params });
      if (text.startsWith("select current_setting")) {
        return Promise.resolve({
          rows: [["170000", "PostgreSQL 17.1", null]],
          count: 1,
          notices: [],
        });
      }
      return Promise.resolve({ rows: [], count: 0, reported: null, notices: [] });
    },
    batch: () => Promise.resolve([]),
  };
  registerRawLock(lock());
  const db = connect(pool, { schema: app });
  await db.connected;
  calls.length = 0;
  return { db, calls };
}

afterEach(() => registerRawLock(undefined));

const isWire = (value: unknown): boolean => value === null || typeof value === "string";

/** The parameters as JSON, with a bigint written `1n`. */
const show = (params: readonly unknown[]): string =>
  `[${params.map((value) => (typeof value === "bigint" ? `${String(value)}n` : JSON.stringify(value))).join(",")}]`;

test("a fragment hands the driver text, or is refused", async () => {
  const { db, calls } = await open();
  const { tasks } = db as never as { tasks: { find(options: object): Promise<unknown> } };
  const outcomes: Record<string, string> = {};
  for (const kind of Object.values(KIND)) {
    calls.length = 0;
    try {
      await tasks.find({
        where: { title: fragment`${fragment.column} = ${kind.value() as never}` },
        limit: 1,
      });
      const params = calls.at(-1)?.params ?? [];
      // The last parameter is the limit.
      expect(params.every(isWire)).toBe(true);
      outcomes[kind.name] = `sent ${JSON.stringify(params.slice(0, -1))}`;
    } catch (error) {
      outcomes[kind.name] = `refused ${(error as { code?: string }).code ?? "without a code"}`;
    }
  }
  expect(outcomes).toEqual({
    "integer 42": 'sent ["42"]',
    "integer -0": 'sent ["0"]',
    "float 1.5": 'sent ["1.5"]',
    "float 0.1+0.2": 'sent ["0.30000000000000004"]',
    "float 1e21": 'sent ["1e+21"]',
    NaN: "refused OKM1125",
    "bigint 2^53+1": 'sent ["9007199254740993"]',
    "boolean true": 'sent ["true"]',
    "boolean false": 'sent ["false"]',
    // A `Date` is written as ISO text with a `timestamptz` cast, and an invalid one is refused.
    Date: 'sent ["2024-02-29T23:59:59.123Z"]',
    "Date invalid": "refused OKM1125",
    Uint8Array: "refused OKM1125",
    Buffer: "refused OKM1125",
    "plain object": "refused OKM1125",
    "array of numbers": "refused OKM1125",
    "array of strings": "refused OKM1125",
    "empty array": "refused OKM1125",
    // SQL null is written as the word, so no parameter is sent.
    null: "sent []",
    undefined: "refused OKM1125",
    "string x": 'sent ["x"]',
  });
});

test("typed raw hands the driver text, or is refused, except a number or a bigint given to a bigint parameter", async () => {
  const { db, calls } = await open();
  const run = raw as unknown as (db: object, sql: string, params: unknown) => Promise<unknown>;
  const handed: string[] = [];
  for (const kind of Object.values(KIND)) {
    for (const type of TYPES) {
      calls.length = 0;
      try {
        await run(db, sqlFor(type), [kind.value()]);
      } catch {
        // Refused before the driver, with a code or without one. `calls` holds nothing.
        expect(calls).toEqual([]);
        continue;
      }
      const params = calls.at(-1)?.params ?? [];
      if (!params.every(isWire)) handed.push(`${type} <- ${kind.name}: ${show(params)}`);
    }
  }
  // The one lane that is not text all the way down, and only for a `bigint` parameter. The adapter sends such a statement as it always
  // did, described first (`param-parity-pg.test.ts`), so the number means what it meant.
  expect(handed).toEqual([
    "bigint <- integer 42: [42]",
    "bigint <- integer -0: [0]",
    "bigint <- bigint 2^53+1: [9007199254740993n]",
  ]);
});
