/**
 * Which result types Bun.sql delivers as text on a named statement.
 *
 * The test asks the server for every built-in type, runs a sample through a
 * `prepare: true` client and a `prepare: false` client, and keeps the OIDs
 * whose bytes agree. `PROVEN_TEXT` has to be that list, so a Bun release that
 * changes a type fails here before it changes a user's data.
 */

import { SQL } from "bun";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { PARAM_TYPES, PROVEN_TEXT, RESULT_OID } from "../src/adapters/pg/bunsql-shared.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const gate = await loadPostgresGate();

/** One sample literal per built-in type name. A type with no sample is not proven. */
const SAMPLES: Readonly<Record<string, string>> = {
  bool: "true",
  bytea: "\\x0102",
  char: "a",
  name: "abc",
  int8: "9007199254740993",
  int2: "7",
  int4: "42",
  text: "hi",
  oid: "5",
  tid: "(0,1)",
  xid: "5",
  cid: "5",
  json: '{"a": 1}',
  xml: "<a/>",
  point: "(1,2)",
  lseg: "[(1,2),(3,4)]",
  path: "[(1,2),(3,4)]",
  box: "(3,4),(1,2)",
  polygon: "((1,2),(3,4),(5,6))",
  line: "{1,2,3}",
  cidr: "10.0.0.0/8",
  float4: "1.5",
  float8: "2.5",
  circle: "<(1,2),3>",
  money: "$1.00",
  macaddr: "08:00:2b:01:02:03",
  inet: "10.0.0.1",
  bpchar: "ab",
  varchar: "ab",
  date: "2026-01-02",
  time: "01:02:03",
  timestamp: "2026-01-02 03:04:05",
  timestamptz: "2026-01-02 03:04:05+00",
  interval: "1 day",
  timetz: "01:02:03+00",
  bit: "1",
  varbit: "101",
  numeric: "12.5",
  uuid: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f",
  jsonb: '{"a": 1}',
  tsvector: "'a'",
  tsquery: "'a'",
  int4range: "[1,5)",
  numrange: "[1,5)",
  tsrange: "[2026-01-01,2026-01-05)",
  tstzrange: "[2026-01-01,2026-01-05)",
  daterange: "[2026-01-01,2026-01-05)",
  int8range: "[1,5)",
  macaddr8: "08:00:2b:01:02:03:04:05",
  pg_lsn: "0/16B3748",
  txid_snapshot: "10:20:",
  pg_snapshot: "10:20:",
};

type Probe = { readonly named: SQL; readonly plain: SQL };
let probe: Probe | undefined;

beforeAll(() => {
  probe = {
    named: new SQL(primaryUrl(), { max: 1, prepare: true, bigint: false, idleTimeout: 5 }),
    plain: new SQL(primaryUrl(), { max: 1, prepare: false, bigint: false, idleTimeout: 5 }),
  };
});
afterAll(async () => {
  await probe?.named.close();
  await probe?.plain.close();
});

type Cell = Uint8Array | null | undefined;

/**
 * The OIDs of the sampled types whose named result bytes equal the unnamed bytes.
 *
 * `$1::text::T` keeps the parameter a string, so the json double encoding does
 * not look like a binary result.
 */
async function derive(
  clients: Probe,
  samples: Readonly<Record<string, string>>,
): Promise<readonly number[]> {
  const rows = (await clients.plain.unsafe(
    "select oid::int as oid, typname, typarray::int as arr from pg_type where typname = any($1::text[]) and typnamespace = 'pg_catalog'::regnamespace",
    [`{${Object.keys(samples).join(",")}}`],
  )) as { oid: number; typname: string; arr: number }[];
  const proven = new Set<number>();
  for (const row of rows) {
    const value = samples[row.typname] as string;
    for (const [oid, select] of [
      [row.oid, `select $1::text::pg_catalog."${row.typname}"`],
      [row.arr, `select array[$1::text::pg_catalog."${row.typname}"]`],
    ] as const) {
      if (oid === 0) continue;
      const plain = (await clients.plain.unsafe(select, [value]).raw()) as Cell[][];
      let named: Cell[][] & { columns?: { type: number }[] } = [];
      for (let run = 0; run < 3; run += 1) {
        named = (await clients.named.unsafe(select, [value]).raw()) as typeof named;
      }
      if (named.columns?.[0]?.type !== oid) throw new Error(`${select} returned another OID`);
      const left = Buffer.from((plain[0]?.[0] ?? new Uint8Array()) as Uint8Array);
      const right = Buffer.from((named[0]?.[0] ?? new Uint8Array()) as Uint8Array);
      if (left.equals(right)) proven.add(oid);
    }
  }
  return [...proven].sort((a, b) => a - b);
}

/** What a list gets wrong against what the server delivered. */
function gap(list: readonly number[], derived: readonly number[]): readonly string[] {
  const have = new Set(derived);
  const wrong = list.filter((oid) => !have.has(oid)).map((oid) => `${oid} is binary or unproven`);
  const known = new Set(list);
  return wrong.concat(derived.filter((oid) => !known.has(oid)).map((oid) => `${oid} is missing`));
}

postgresTest(
  gate,
  "PROVEN_TEXT is the list of OIDs Bun delivers as text on a named statement",
  async () => {
    const derived = await derive(probe as Probe, SAMPLES);
    expect(gap(PROVEN_TEXT, derived)).toEqual([]);
  },
);

postgresTest(gate, "the eleven binary OIDs are not in the list", async () => {
  const binary = [16, 17, 23, 700, 701, 1083, 1114, 1184, 1700, 1007, 1021];
  const derived = await derive(probe as Probe, SAMPLES);
  for (const oid of binary) {
    expect(PROVEN_TEXT).not.toContain(oid);
    expect(derived).not.toContain(oid);
  }
});

postgresTest(
  gate,
  "a list with a binary OID added, or a proven OID dropped, fails the check",
  async () => {
    const derived = await derive(probe as Probe, SAMPLES);
    expect(gap([...PROVEN_TEXT, 23], derived)).toEqual(["23 is binary or unproven"]);
    expect(gap([...PROVEN_TEXT, 1184], derived)).toEqual(["1184 is binary or unproven"]);
    expect(gap(PROVEN_TEXT.slice(1), derived)).toEqual([`${PROVEN_TEXT[0]} is missing`]);
  },
);

test("every result type the runtime expects is proven, and a parameter type never needs a result OID", () => {
  for (const [name, oid] of Object.entries(RESULT_OID)) {
    expect(PROVEN_TEXT, name).toContain(oid);
  }
  expect(new Set(PARAM_TYPES).size).toBe(PARAM_TYPES.length);
});
