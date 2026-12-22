/**
 * The decode layer without a database (decision:pin-datestyle-iso-and-check-the-other-decode-settings).
 *
 * `instantText` reads a seconds offset, the startup message of node-postgres and Neon WebSocket
 * pins `DateStyle` and merges a URL `options` with the config search path, an array decodes a NULL
 * element, and an array read that fails names its column without showing the value.
 */

import { expect, test } from "bun:test";
import { Client as NeonClient } from "@neondatabase/serverless";
import pg from "pg";

import { mergeOptions, startupClient } from "../src/adapters/pg/startup-client.js";
import { OkmError } from "../src/contracts/error.js";
import { readArray } from "../src/dialects/pg/array-literal.js";
import { decodeTime, instantText } from "../src/dialects/pg/time-codec.js";
import { labelDecode, unreadable } from "../src/dialects/pg/misuse.js";

test("instantText reads the Riyadh local mean time of 1900, +03:06:52, as the instant it is", () => {
  expect(instantText("1900-01-01 00:00:00+03:06:52")).toBe("1899-12-31T20:53:08.000000Z");
  expect(instantText("1900-01-01 00:00:00.123456+03:06:52")).toBe("1899-12-31T20:53:08.123456Z");
  expect(instantText("1899-12-31 20:53:08.5-03:06:52")).toBe("1900-01-01T00:00:00.500000Z");
  // The forms Postgres printed before stay the same.
  expect(instantText("2026-11-03 09:00:53.582634+00")).toBe("2026-11-03T09:00:53.582634Z");
  expect(instantText("2026-11-03 09:00:53+05:30")).toBe("2026-11-03T03:30:53.000000Z");
  expect(instantText("2026-11-03 09:00:53-08")).toBe("2026-11-03T17:00:53.000000Z");
  expect(instantText("infinity")).toBe("infinity");
});

test("a 1900 Riyadh timestamptz is a valid Date in date mode and ISO text in iso mode", () => {
  const wire = "1900-01-01 00:00:00+03:06:52";
  expect(decodeTime("timestamptz", "iso", wire)).toBe("1899-12-31T20:53:08.000000Z");
  const at = decodeTime("timestamptz", "date", wire) as Date;
  expect(at.toISOString()).toBe("1899-12-31T20:53:08.000Z");
});

const CLIENTS = [
  ["node-postgres", pg.Client],
  ["Neon WebSocket", NeonClient],
] as const;

for (const [name, Base] of CLIENTS) {
  test(`${name}: the startup message pins DateStyle ISO and no SET or options is added for it`, () => {
    const Client = startupClient(Base as never) as unknown as new (config: object) => {
      getStartupConf(): Record<string, string>;
    };
    const conf = new Client({
      connectionString: "postgres://u:p@localhost:5432/db",
    }).getStartupConf();
    expect(conf["DateStyle"]).toBe("ISO");
    expect(conf["options"]).toBeUndefined();
    expect(conf["database"]).toBe("db");
  });

  test(`${name}: a URL options and the config searchPath are merged, not one replacing the other`, () => {
    const Client = startupClient(Base as never, '"alpha", public') as unknown as new (
      config: object,
    ) => { getStartupConf(): Record<string, string> };
    const url = `postgres://u:p@localhost:5432/db?options=${encodeURIComponent("endpoint=ep-cool-123")}`;
    const conf = new Client({ connectionString: url }).getStartupConf();
    expect(conf["options"]).toBe('endpoint=ep-cool-123 -c search_path="alpha",\\ public');
    expect(conf["DateStyle"]).toBe("ISO");
    // Without a URL options the path is the whole text.
    const bare = new Client({ connectionString: "postgres://u:p@localhost/db" }).getStartupConf();
    expect(bare["options"]).toBe('-c search_path="alpha",\\ public');
  });
}

test("mergeOptions keeps a text that is the only one and joins two with one space", () => {
  expect(mergeOptions(undefined, undefined)).toBe("");
  expect(mergeOptions("a=1", undefined)).toBe("a=1");
  expect(mergeOptions(undefined, "-c x=1")).toBe("-c x=1");
  expect(mergeOptions("a=1", "-c x=1")).toBe("a=1 -c x=1");
});

test("an array with a NULL element decodes it as null, one level or nested", () => {
  const text = (wire: string): unknown => wire;
  expect(readArray("{a,NULL,b}", 1, text)).toEqual(["a", null, "b"]);
  expect(readArray('{"NULL",NULL}', 1, text)).toEqual(["NULL", null]);
  expect(readArray("{{1,NULL},{NULL,4}}", 2, (w) => Number(w))).toEqual([
    [1, null],
    [null, 4],
  ]);
});

test("an array that cannot be read is OKM1210 naming the column, and never shows the text", () => {
  const decode = labelDecode((wire) => readArray(wire, 1, (item) => item), "files", "tags");
  for (const wire of ["{secret-1,secret-2", "secret-3", "{{secret-4}}", "{a,,secret-5}"]) {
    let caught: unknown;
    try {
      decode(wire);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OkmError);
    const error = caught as OkmError;
    expect(error.code).toBe("OKM1210");
    expect(error.message.startsWith("Column files.tags: array read from the server ")).toBe(true);
    expect(error.message).toContain("The value is not shown.");
    expect(error.message).not.toContain("secret");
    expect(error.table).toBe("files");
    expect(error.columns).toEqual(["tags"]);
  }
});

test("NaN and Infinity in a real or double read name the column and not the value", () => {
  const decode = labelDecode(
    (wire) => {
      const value = Number(wire);
      if (!Number.isFinite(value)) unreadable("double", "must be a finite number");
      return value;
    },
    "readings",
    "x",
  );
  for (const wire of ["NaN", "Infinity", "-Infinity"]) {
    expect(() => decode(wire)).toThrow(
      "Column readings.x: double read from the server must be a finite number. The value is not shown.",
    );
  }
  expect(decode("0.30000000000000004")).toBe(0.30000000000000004);
});

test("instantText moves a BC instant and a five digit year to UTC like any other", () => {
  expect(instantText("0044-03-15 12:00:00+00 BC")).toBe("0044-03-15T12:00:00.000000Z BC");
  expect(instantText("0044-03-15 15:06:52.5+03:06:52 BC")).toBe("0044-03-15T12:00:00.500000Z BC");
  expect(instantText("0001-01-01 00:30:00+02")).toBe("0001-12-31T22:30:00.000000Z BC");
  expect(instantText("0001-12-31 23:00:00-02 BC")).toBe("0001-01-01T01:00:00.000000Z");
  expect(instantText("54088-09-13 05:16:24+03")).toBe("54088-09-13T02:16:24.000000Z");
});
