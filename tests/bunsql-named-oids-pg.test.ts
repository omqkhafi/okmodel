/**
 * Every result type a named Bun.sql statement may return reads as the unnamed client reads it.
 *
 * The test asks the server for every built-in base type, runs a sample of each (and of its array)
 * through a `prepare: true` client and a `prepare: false` client, and turns the named bytes into
 * text with `textOf`. The two have to be equal, and the types Bun read in binary have to be exactly
 * the ones `textOf` knows. A Bun release that reads another type in binary fails here before it
 * changes a user's data.
 */

import { SQL } from "bun";
import { afterAll, beforeAll, expect } from "bun:test";

import { textOf } from "../src/adapters/pg/bun-binary.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const gate = await loadPostgresGate();

/** One sample literal per built-in base type. A selectable type with no sample fails the test. */
const SAMPLES: Readonly<Record<string, string>> = {
  bool: "true",
  bytea: "\\x0102ff",
  char: "a",
  name: "abc",
  int8: "9007199254740993",
  int2: "7",
  int2vector: "1 2",
  int4: "-42",
  regproc: "version",
  text: "hi",
  oid: "5",
  tid: "(0,1)",
  xid: "5",
  cid: "5",
  oidvector: "1 2",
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
  float8: "0.1",
  circle: "<(1,2),3>",
  macaddr8: "08:00:2b:01:02:03:04:05",
  money: "$1.00",
  macaddr: "08:00:2b:01:02:03",
  inet: "10.0.0.1",
  aclitem: "=r/okm",
  bpchar: "ab",
  varchar: "ab",
  date: "2026-01-02",
  time: "01:02:03.5",
  timestamp: "2026-01-02 03:04:05.000001",
  timestamptz: "2026-01-02 03:04:05+00",
  interval: "1 day",
  timetz: "01:02:03+00",
  bit: "1",
  varbit: "101",
  numeric: "-12.50",
  refcursor: "c",
  regprocedure: "version()",
  regoper: "!!",
  regoperator: "+(integer,integer)",
  regclass: "pg_class",
  regtype: "int4",
  uuid: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f",
  txid_snapshot: "10:20:",
  pg_lsn: "0/16B3748",
  tsvector: "'a'",
  tsquery: "'a'",
  gtsvector: "",
  regconfig: "simple",
  regdictionary: "simple",
  jsonb: '{"a": 1}',
  jsonpath: "$.a",
  regnamespace: "pg_catalog",
  regrole: "okm",
  regcollation: '"C"',
  pg_snapshot: "10:20:",
  xid8: "5",
  // PostgreSQL 19.
  oid8: "5",
  regdatabase: "template1",
  int4range: "[1,5)",
  numrange: "[1,5)",
  tsrange: "[2026-01-01,2026-01-05)",
  tstzrange: "[2026-01-01,2026-01-05)",
  daterange: "[2026-01-01,2026-01-05)",
  int8range: "[1,5)",
  int4multirange: "{[1,5)}",
  int8multirange: "{[1,5)}",
  nummultirange: "{[1,5)}",
  datemultirange: "{[2026-01-01,2026-01-05)}",
  tsmultirange: "{[2026-01-01,2026-01-05)}",
  tstzmultirange: "{[2026-01-01,2026-01-05)}",
};

/** Base types with no input function a statement can call: a catalog fills them. */
const NOT_SELECTABLE: readonly string[] = [
  "pg_node_tree",
  "pg_ndistinct",
  "pg_dependencies",
  "pg_brin_bloom_summary",
  "pg_brin_minmax_multi_summary",
  "pg_mcv_list",
  "gtsvector",
];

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

type Cell = Uint8Array | null;

postgresTest(
  gate,
  "every built-in type, named and read through textOf, equals the unnamed text",
  async () => {
    const { named, plain } = probe as Probe;
    const types = (await plain.unsafe(
      "select oid::int as oid, typname, typarray::int as arr from pg_type where typtype in ('b','r','m') and typnamespace = 'pg_catalog'::regnamespace and typname not like '\\_%' order by oid",
    )) as { oid: number; typname: string; arr: number }[];
    const missing = types
      .map((row) => row.typname)
      .filter((name) => !(name in SAMPLES) && !NOT_SELECTABLE.includes(name));
    expect(missing).toEqual([]);

    const different: string[] = [];
    const binary = new Set<number>();
    for (const type of types) {
      if (NOT_SELECTABLE.includes(type.typname)) continue;
      const value = SAMPLES[type.typname] as string;
      for (const [oid, select] of [
        [type.oid, `select $1::text::pg_catalog."${type.typname}"`],
        [type.arr, `select array[$1::text::pg_catalog."${type.typname}"]`],
      ] as const) {
        if (oid === 0) continue;
        const left = (
          (await plain.unsafe(select, [value]).raw()) as Cell[][]
        )[0]?.[0] as Uint8Array;
        // Twice: the first run prepares, the second runs the cached statement.
        for (let run = 0; run < 2; run += 1) {
          const result = (await named.unsafe(select, [value]).raw()) as Cell[][] & {
            columns: { type: number }[];
          };
          expect(result.columns[0]?.type, select).toBe(oid);
          const right = result[0]?.[0] as Uint8Array;
          const read = textOf(oid, right);
          if (read !== undefined) binary.add(oid);
          const text = read ?? Buffer.from(right).toString();
          if (text !== Buffer.from(left).toString()) {
            different.push(`${select}: ${Buffer.from(left).toString()} / ${text}`);
          }
        }
      }
    }
    expect(different).toEqual([]);
    expect([...binary].sort((a, b) => a - b)).toEqual([
      16, 17, 23, 700, 701, 1007, 1021, 1083, 1114, 1184, 1700,
    ]);
  },
);

postgresTest(gate, "a domain reports its base type, so textOf covers it", async () => {
  const { named, plain } = probe as Probe;
  await plain.unsafe("drop domain if exists okm_oid_positive");
  await plain.unsafe("create domain okm_oid_positive as int4 check (value > 0)");
  try {
    const result = (await named
      .unsafe("select $1::text::okm_oid_positive", ["7"])
      .raw()) as Cell[][] & { columns: { type: number }[] };
    expect(result.columns[0]?.type).toBe(23);
    expect(textOf(23, result[0]?.[0] as Uint8Array)).toBe("7");
  } finally {
    await plain.unsafe("drop domain okm_oid_positive");
  }
});
