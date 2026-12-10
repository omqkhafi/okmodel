/**
 * Codec round trips.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { json } from "../src/dialects/pg/json.js";

import {
  t,
  jsonReplacer,
  type ColumnBuilder,
  type ColumnFlags,
  type Range,
} from "../src/dialects/pg/index.js";
import { loadTimeCodecs } from "../src/dialects/pg/time.js";

await loadTimeCodecs();
const T = { mode: "temporal" } as const;

test("scalar codecs round-trip", () => {
  round(t.smallint(), 12);
  round(t.smallint(), -32_768);
  round(t.integer(), 2_147_483_647);
  round(t.bigint(), "-9007199254740993");
  round(t.bigint({ as: "number" }), 42);
  round(t.bigint({ as: "bigint" }), 42n);
  round(t.numeric(), "10.50");
  round(t.numeric(10, 2), "3.14");
  round(t.numeric(8, 0, { as: "number" }), 8);
  round(t.real(), 1.5);
  expect(t.double().encode(-0)).toBe("0");
  expect(t.double().decode("-0")).toBe(0);
  round(t.text(), "hello");
  round(t.varchar(4), "ab");
  round(t.char(2), "xy");
  round(t.citext(), "AbC");
  round(t.boolean(), true);
  round(t.boolean(), false);
  expect(t.boolean().decode("t")).toBe(true);
  round(t.bytea(), new Uint8Array([0, 255, 16]));
  round(json<{ readonly n: number }>(), { n: 1 });
  round(t.jsonb(), ["a", null]);
  round(t.uuid(), "01890c40-7e8a-7c3e-8c3e-9c6d5c2a1b00");
  round(t.timestamptz(T), Temporal.Instant.from("2020-01-02T03:04:05.123456789Z"));
  round(t.timestamptz({ ...T, precision: 0 }), Temporal.Instant.from("2020-01-02T03:04:05Z"));
  round(t.timestamp(T), Temporal.PlainDateTime.from("2020-01-02T03:04:05.1"));
  round(t.date(T), Temporal.PlainDate.from("2020-01-02"));
  round(t.time({ ...T, precision: 0 }), Temporal.PlainTime.from("03:04:05"));
  round(t.timetz(T), {
    time: Temporal.PlainTime.from("03:04:05"),
    offset: "+00:00",
  });
  round(t.interval(T), Temporal.Duration.from("P1DT2H"));
  round(t.interval({ ...T, fields: "day to second" }), Temporal.Duration.from("PT2H"));
  round(t.tsvector(), "cat:1 fat:2");
  round(t.ltree(), "Top.Science.Astronomy");
  round(t.enum("color", ["red", "blue"]), "red");
  round(t.inet(), "192.0.2.1");
  round(t.inet(), "2001:db8::1");
  round(t.cidr(), "192.0.2.0/24");
  round(t.macaddr(), "08:00:2b:01:02:03");
  round(t.macaddr8(), "08:00:2b:01:02:03:04:05");
  round(t.point(), { x: 1, y: -2.5 });
  round(t.line(), { a: 1, b: 0, c: -1 });
});

test("ranges, arrays, and json bigint round-trip", () => {
  const span: Range<number> = {
    empty: false,
    lower: 1,
    upper: 10,
    lowerInclusive: true,
    upperInclusive: false,
  };
  round(t.int4range(), span);
  round(t.int4range(), { empty: true });
  round(t.int8range(), {
    empty: false,
    lower: "1",
    upper: null,
    lowerInclusive: false,
    upperInclusive: false,
  });
  round(t.numrange(), {
    empty: false,
    lower: "1.5",
    upper: "2",
    lowerInclusive: true,
    upperInclusive: true,
  });
  round(t.daterange(), {
    empty: false,
    lower: Temporal.PlainDate.from("2020-01-01"),
    upper: Temporal.PlainDate.from("2020-01-03"),
    lowerInclusive: true,
    upperInclusive: false,
  });
  round(t.tstzrange(), {
    empty: false,
    lower: Temporal.Instant.from("2020-01-01T00:00:00Z"),
    upper: null,
    lowerInclusive: true,
    upperInclusive: false,
  });
  const tags = t.text().array();
  round(tags, ["a", 'say "hi"', "comma, here"]);
  round(t.integer().array({ dims: 2 }), [
    [1, 2],
    [3, 4],
  ]);
  expect(JSON.stringify({ n: 1n }, jsonReplacer)).toBe('{"n":"1"}');
});

test("OKM1210 rejects a value a codec cannot accept", () => {
  expect(codeOf(() => t.smallint().encode(40_000))).toBe("OKM1210");
  expect(codeOf(() => t.bigint({ as: "number" }).decode("9007199254740993"))).toBe("OKM1210");
  expect(codeOf(() => t.varchar(2).encode("abcd"))).toBe("OKM1210");
  expect(codeOf(() => t.numeric().encode("1.2.3"))).toBe("OKM1210");
  expect(codeOf(() => t.numeric().decode("nope"))).toBe("OKM1210");
  expect(codeOf(() => t.timestamptz(T).decode("not-a-time"))).toBe("OKM1210");
  expect(codeOf(() => t.timestamptz().encode("not-a-time"))).toBe("OKM1210");
  expect(codeOf(() => t.point().decode("nope"))).toBe("OKM1210");
  expect(codeOf(() => t.boolean().decode("yes"))).toBe("OKM1210");
  expect(codeOf(() => t.ltree().encode("bad label"))).toBe("OKM1210");
  const listed = t.text().picklist(["a", "b"]);
  expect(codeOf(() => listed.encode("c" as "a"))).toBe("OKM1210");
});

test("a missing Temporal global says the app must supply it", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Temporal");
  Object.defineProperty(globalThis, "Temporal", {
    configurable: true,
    writable: true,
    value: undefined,
  });
  try {
    let error: unknown;
    try {
      t.timestamptz(T).decode("2020-01-01T00:00:00Z");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(OkmError);
    if (error instanceof OkmError) {
      expect(error.code).toBe("OKM1210");
      expect(error.message).toContain("globalThis.Temporal");
      expect(error.message).toContain("polyfill");
    }
  } finally {
    if (descriptor === undefined) {
      Reflect.deleteProperty(globalThis, "Temporal");
    } else {
      Object.defineProperty(globalThis, "Temporal", descriptor);
    }
  }
});

function codeOf(run: () => void): string {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return error.code;
    throw error;
  }
  throw new Error("expected OkmError");
}

function round<TValue, TFlags extends ColumnFlags>(
  column: ColumnBuilder<TValue, TFlags>,
  value: TValue,
): void {
  const decoded = column.decode(column.encode(value));
  if (value instanceof Uint8Array && decoded instanceof Uint8Array) {
    expect([...decoded]).toEqual([...value]);
    return;
  }
  if (isTemporal(value) && isTemporal(decoded)) {
    expect(decoded.toString()).toBe(value.toString());
    return;
  }
  if (isTimeZone(value) && isTimeZone(decoded)) {
    expect(decoded.offset).toBe(value.offset);
    expect(decoded.time.toString()).toBe(value.time.toString());
    return;
  }
  if (isBoundRange(value) && isBoundRange(decoded)) {
    expect(temporalText(decoded.lower)).toBe(temporalText(value.lower));
    expect(temporalText(decoded.upper)).toBe(temporalText(value.upper));
    expect(decoded.lowerInclusive).toBe(value.lowerInclusive);
    expect(decoded.upperInclusive).toBe(value.upperInclusive);
    return;
  }
  expect(decoded).toEqual(value);
}

function isTemporal(value: unknown): value is { toString(): string } {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.toString.call(value).startsWith("[object Temporal.")
  );
}

function isTimeZone(
  value: unknown,
): value is { readonly time: Temporal.PlainTime; readonly offset: string } {
  return typeof value === "object" && value !== null && "offset" in value && "time" in value;
}

function isBoundRange(value: unknown): value is {
  readonly empty: false;
  readonly lower: unknown;
  readonly upper: unknown;
  readonly lowerInclusive: boolean;
  readonly upperInclusive: boolean;
} {
  return typeof value === "object" && value !== null && "lowerInclusive" in value;
}

function temporalText(value: unknown): unknown {
  if (isTemporal(value)) {
    return value.toString();
  }
  return value;
}
