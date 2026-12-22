/**
 * `textOf` against the server, on many values of every type Bun.sql reads in binary.
 *
 * Each case sends the same values to a `prepare: true` client and a `prepare: false` client and
 * compares the server's text with the text made from the binary cell. The values are seeded, so a
 * failure repeats. The session runs in UTC. A second run in another zone compares what the date
 * codecs make of each text, because the binary form carries no zone.
 */

import { SQL } from "bun";
import { expect } from "bun:test";

import { textOf } from "../src/adapters/pg/bun-binary.js";
import { instantText } from "../src/dialects/pg/time-codec.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const gate = await loadPostgresGate();

const COUNT = 10_000;
const BINARY_OID: Readonly<Record<string, number>> = {
  bool: 16,
  bytea: 17,
  int4: 23,
  float4: 700,
  float8: 701,
  time: 1083,
  timestamp: 1114,
  timestamptz: 1184,
  numeric: 1700,
  "int4[]": 1007,
  "float4[]": 1021,
};

/** Mulberry32: the same values on every run. */
function seeded(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below);
  };
}

type Random = ReturnType<typeof seeded>;

const digits = (random: Random, length: number): string =>
  Array.from({ length }, () => String(random(10))).join("");

const view = new DataView(new ArrayBuffer(8));

function float8(random: Random): string {
  view.setUint32(0, random(2 ** 32));
  view.setUint32(4, random(2 ** 32));
  return String(view.getFloat64(0));
}

/** Integers and binary fractions near the sizes where the shortest form has a tie or a bound. */
function float8Edge(random: Random): string {
  const power = 2 ** (45 + random(25));
  const step = power / 2 ** 52;
  return String((random(2) === 0 ? 1 : -1) * (power + (random(64) - 8) * step));
}

function float4(random: Random): string {
  view.setUint32(0, random(2 ** 32));
  return String(view.getFloat32(0));
}

function int4(random: Random): string {
  return String(random(2 ** 32) - 2 ** 31);
}

function numeric(random: Random): string {
  const sign = random(2) === 0 ? "" : "-";
  const whole = random(4) === 0 ? "0" : digits(random, 1 + random(40));
  const scale = random(3) === 0 ? 0 : 1 + random(30);
  const zeros = random(4) === 0 ? "0".repeat(random(12)) : "";
  return `${sign}${whole}${scale === 0 ? zeros : `.${zeros}${digits(random, scale)}`}`;
}

/** An array literal: empty, one or two dimensions, sometimes a lower bound of 0, with NULLs. */
function arrayOf(random: Random, element: (random: Random) => string): string {
  if (random(20) === 0) return "{}";
  const item = (): string => (random(8) === 0 ? "NULL" : element(random));
  const row = (length: number): string => `{${Array.from({ length }, item).join(",")}}`;
  const length = 1 + random(4);
  if (random(6) === 0) {
    const width = 1 + random(3);
    return `{${Array.from({ length }, () => row(width)).join(",")}}`;
  }
  if (random(6) === 0) return `[0:${String(length - 1)}]=${row(length)}`;
  return row(length);
}

type Case = {
  readonly type: string;
  /** Fixed values, then `COUNT` seeded ones. */
  readonly edges: readonly string[];
  readonly value: (random: Random) => string;
  /** SQL that turns the text `v` into the type. Default `v::type`. */
  readonly sql?: string;
};

const FLOAT_EDGES = ["NaN", "Infinity", "-Infinity", "0", "-0", "1", "-1.5", "1e15", "1e-4"];
const TIME_EDGES = ["infinity", "-infinity", "2000-01-01 00:00:00", "1999-12-31 23:59:59.999999"];

/** A wall time as microseconds added to 2000, over the whole range Postgres holds. */
const moment = (random: Random): string => {
  const wide = random(4);
  // Days from 2000: a few centuries, the BC years, or out to year 294000.
  const days =
    wide === 0
      ? random(100_000_000) - 2_400_000
      : wide === 1
        ? random(2_000_000) - 2_400_000
        : random(200_000) - 100_000;
  return `${String(days)} ${String(random(86_400))} ${String(random(2) * random(1_000_000))}`;
};
const AT = (zone: string): string =>
  `case when v ~ '^-?\\d+ \\d+ \\d+$' then (timestamp '2000-01-01' + make_interval(days => split_part(v,' ',1)::int, secs => split_part(v,' ',2)::int) + split_part(v,' ',3)::int * interval '1 microsecond')${zone} else v::${zone === "" ? "timestamp" : "timestamptz"} end`;

const CASES: readonly Case[] = [
  { type: "bool", edges: ["t", "f"], value: (random) => (random(2) === 0 ? "t" : "f") },
  {
    type: "bytea",
    edges: ["\\x", "\\x00", "\\xff"],
    value: (random) =>
      `\\x${Array.from({ length: random(40) }, () => random(256).toString(16).padStart(2, "0")).join("")}`,
  },
  { type: "int4", edges: ["0", "-2147483648", "2147483647"], value: int4 },
  {
    type: "float4",
    edges: [
      ...FLOAT_EDGES,
      "3.4028235e38",
      "-3.4028235e38",
      "1e-45",
      "1.1754944e-38",
      "1e6",
      "999999",
      "33554432",
      // Every power of two, where the interval below is half as wide.
      ...Array.from({ length: 277 }, (_, index) => String(2 ** (index - 149))),
    ],
    value: float4,
  },
  {
    type: "float8",
    edges: [
      ...FLOAT_EDGES,
      "5e-324",
      "2.2250738585072014e-308",
      "1.7976931348623157e308",
      "1e23",
      "9007199254740993",
      "1125899906842624.125",
      ...Array.from({ length: 2098 }, (_, index) => String(2 ** (index - 1074))),
    ],
    value: (random) => (random(3) === 0 ? float8Edge(random) : float8(random)),
  },
  {
    type: "numeric",
    edges: [
      "NaN",
      "Infinity",
      "-Infinity",
      "0",
      "0.00",
      "-0.000000001",
      "10000",
      "1e100",
      "1e-100",
      "100000000.00000001",
      "12345678901234567890.123456789",
    ],
    value: numeric,
  },
  {
    type: "time",
    edges: ["00:00:00", "24:00:00", "23:59:59.999999", "00:00:00.000001", "12:30:00.5"],
    value: (random) =>
      `${String(random(24))}:${String(random(60))}:${String(random(60))}.${digits(random, random(7))}`,
  },
  {
    type: "timestamp",
    edges: [
      ...TIME_EDGES,
      "4713-01-01 00:00:00 BC",
      "0001-12-31 23:59:59 BC",
      "0001-01-01 00:00:00",
      "294276-12-31 23:59:59.999999",
      "2000-02-29 00:00:00",
      "1900-03-01 00:00:00",
    ],
    value: moment,
    sql: AT(""),
  },
  {
    type: "timestamptz",
    edges: [
      ...TIME_EDGES,
      "4713-01-01 00:00:00+00 BC",
      "0001-12-31 23:59:59+00 BC",
      "0001-01-01 00:30:00+02",
      "294276-12-31 23:59:59.999999+00",
    ],
    value: moment,
    sql: AT(" at time zone 'UTC'"),
  },
  {
    type: "int4[]",
    edges: ["{}", "{NULL}", "[0:1]={1,2}", "{{1},{2}}"],
    value: (r) => arrayOf(r, int4),
  },
  {
    type: "float4[]",
    edges: ["{}", "{NaN,-Infinity,-0}", "[0:1]={1.5,NULL}", "{{1,2},{3,4}}"],
    value: (r) => arrayOf(r, float4),
  },
];

type Cell = Uint8Array | null;

/** The server's text and the text made from the binary cell, for every value of one case. */
async function both(
  one: Case,
  zone: string,
): Promise<{ values: string[]; server: (string | null)[]; read: (string | null)[] }> {
  const random = seeded(BINARY_OID[one.type] as number);
  const values = [...one.edges, ...Array.from({ length: COUNT }, () => one.value(random))];
  const options = {
    max: 1,
    bigint: false,
    idleTimeout: 5,
    connection: { TimeZone: zone },
  };
  const named = new SQL(primaryUrl(), { ...options, prepare: true });
  const plain = new SQL(primaryUrl(), { ...options, prepare: false });
  try {
    const text = `select ${one.sql ?? `v::${one.type}`} from json_array_elements_text($1::text::json) with ordinality as a(v, n) order by n`;
    const param = [JSON.stringify(values)];
    const left = (await plain.unsafe(text, param).raw()) as Cell[][];
    const right = (await named.unsafe(text, param).raw()) as Cell[][] & {
      columns: { type: number }[];
    };
    const oid = BINARY_OID[one.type] as number;
    expect(right.columns[0]?.type).toBe(oid);
    return {
      values,
      server: left.map((row) => (row[0] === null ? null : Buffer.from(row[0]!).toString())),
      read: right.map((row) => (row[0] === null ? null : (textOf(oid, row[0]!) ?? null))),
    };
  } finally {
    await named.close();
    await plain.close();
  }
}

for (const one of CASES) {
  postgresTest(
    gate,
    `${one.type}: the text of ${String(COUNT)} binary cells is the server's text`,
    async () => {
      const { values, server, read } = await both(one, "UTC");
      expect(server.length).toBe(values.length);
      const wrong = server.flatMap((text, index) =>
        text === read[index] ? [] : [{ value: values[index], server: text, read: read[index] }],
      );
      expect(wrong.length, JSON.stringify(wrong.slice(0, 5))).toBe(0);
    },
    120_000,
  );
}

postgresTest(
  gate,
  "in a zone that is not UTC the date codec reads both texts of a timestamptz the same",
  async () => {
    const one = CASES.find((item) => item.type === "timestamptz") as Case;
    // Riyadh has a local mean time with seconds before 1947.
    const { values, server, read } = await both(one, "Asia/Riyadh");
    expect(server.some((text) => text?.includes("+03"))).toBe(true);
    const wrong = server.flatMap((text, index) => {
      const left = instantText(text as string);
      const right = instantText(read[index] as string);
      // Past year 275760 a Date cannot move an instant, and the codec keeps the text it was sent.
      const year = Number((text as string).split("-")[0]);
      return left === right || year > 275_759
        ? []
        : [{ value: values[index], server: text, read: read[index], left, right }];
    });
    expect(wrong.length, JSON.stringify(wrong.slice(0, 5))).toBe(0);
  },
  120_000,
);
