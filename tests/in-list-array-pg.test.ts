/**
 * `inList` and `notIn` on a plain column are one array parameter.
 *
 * `= any($1::type[])` and `<> all($1::type[])` give a list of any length one
 * statement text, one cache entry, and no 65,533-parameter limit. The rows come
 * from plain JavaScript over the seed, and from the `or` of equalities, which
 * never takes the array path. Each type is its own test, on each driver.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  DRIVERS,
  driverRuns,
  openClient,
  type DriverName,
  type Opened,
} from "../packages/harness/src/client-matrix.js";
import {
  loadPostgresGate,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import { OkmError } from "../src/contracts/error.js";
import {
  bigint,
  boolean,
  bytea,
  char,
  cidr,
  date,
  double,
  eq,
  inList,
  inet,
  integer,
  interval,
  jsonb,
  macaddr,
  notIn,
  numeric,
  or,
  real,
  schema,
  smallint,
  table,
  text,
  time,
  timestamp,
  timestamptz,
  timetz,
  uuid,
  varchar,
} from "../src/dialects/pg/index.js";

type Kind = {
  readonly column: string;
  readonly values: readonly [unknown, unknown, unknown, unknown];
};

/** One column per type, and four distinct values of it. Row `n` holds value `(n - 1) % 4`. */
const KINDS: readonly Kind[] = [
  { column: "smallint", values: [1, 2, 3, 4] },
  { column: "integer", values: [10, 20, 30, 40] },
  { column: "bigint", values: [10n ** 12n, 10n ** 12n + 1n, 10n ** 12n + 2n, 10n ** 12n + 3n] },
  { column: "numeric", values: ["1.50", "2.50", "3.50", "4.50"] },
  { column: "real", values: [1.5, 2.5, 3.5, 4.5] },
  { column: "double", values: [1.25, 2.25, 3.25, 4.25] },
  { column: "boolean", values: [true, false, true, false] },
  { column: "text", values: ["a", "b'c", 'd"e', "f\\g,h"] },
  { column: "varchar", values: ["aa", "bb", "cc", "dd"] },
  { column: "char", values: ["ab", "cd", "ef", "gh"] },
  {
    column: "uuid",
    values: [
      "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c01",
      "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c02",
      "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c03",
      "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c04",
    ],
  },
  {
    column: "timestamptz",
    values: [
      "2026-01-01T00:00:00Z",
      "2026-02-01T00:00:00Z",
      "2026-03-01T00:00:00Z",
      "2026-04-01T00:00:00Z",
    ],
  },
  {
    column: "timestamp",
    values: [
      "2026-01-01T00:00:00",
      "2026-02-01T00:00:00",
      "2026-03-01T00:00:00",
      "2026-04-01T00:00:00",
    ],
  },
  { column: "date", values: ["2026-01-01", "2026-02-01", "2026-03-01", "2026-04-01"] },
  { column: "time", values: ["01:00:00", "02:00:00", "03:00:00", "04:00:00"] },
  { column: "timetz", values: ["01:00:00+00", "02:00:00+00", "03:00:00+00", "04:00:00+00"] },
  { column: "interval", values: ["PT1H", "PT2H", "PT3H", "PT4H"] },
  { column: "jsonb", values: [{ a: 1 }, { a: 2 }, { b: "x" }, [1, 2]] },
  {
    column: "bytea",
    values: [
      new Uint8Array([1]),
      new Uint8Array([2, 92]),
      new Uint8Array([3, 34]),
      new Uint8Array([4]),
    ],
  },
  { column: "inet", values: ["10.0.0.1", "10.0.0.2", "10.0.0.3", "10.0.0.4"] },
  { column: "cidr", values: ["10.1.0.0/16", "10.2.0.0/16", "10.3.0.0/16", "10.4.0.0/16"] },
  {
    column: "macaddr",
    values: ["08:00:2b:01:02:01", "08:00:2b:01:02:02", "08:00:2b:01:02:03", "08:00:2b:01:02:04"],
  },
];

const kinds = table("kinds", {
  id: integer().primaryKey(),
  smallint: smallint(),
  integer: integer(),
  bigint: bigint({ as: "bigint" }),
  numeric: numeric(10, 2),
  real: real(),
  double: double(),
  boolean: boolean(),
  text: text(),
  varchar: varchar(20),
  char: char(3),
  uuid: uuid(),
  timestamptz: timestamptz(),
  timestamp: timestamp(),
  date: date(),
  time: time(),
  timetz: timetz(),
  interval: interval(),
  jsonb: jsonb(),
  bytea: bytea(),
  inet: inet(),
  cidr: cidr(),
  macaddr: macaddr(),
  maybe: integer().nullable(),
});
const app = schema({ casing: "snake", tables: [kinds] });

const ROWS = 8;
const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

function seedRow(n: number): Record<string, unknown> {
  const row: Record<string, unknown> = { id: n, maybe: n % 2 === 0 ? null : n };
  for (const kind of KINDS) row[kind.column] = kind.values[(n - 1) % 4];
  return row;
}

const same = (a: unknown, b: unknown): boolean => {
  const text = (value: unknown): string =>
    JSON.stringify(value, (_key, item: unknown) =>
      typeof item === "bigint" ? `${String(item)}n` : item instanceof Uint8Array ? [...item] : item,
    );
  return text(a) === text(b);
};

for (const driver of DRIVERS) {
  describe(`${driver} inList and notIn`, () => {
    const skip = !driverRuns(driver) || (driver !== "PGlite" && !gate.run);
    let opened: Opened<typeof app> | undefined;
    const client = (): Opened<typeof app>["db"] => {
      if (opened === undefined) throw new Error("client is not open");
      return opened.db;
    };

    beforeAll(async () => {
      if (skip) return;
      opened = await openClient(driver as DriverName, app);
      await opened.db.kinds.insert(
        Array.from({ length: ROWS }, (_, index) => seedRow(index + 1)) as never,
      );
    }, 60_000);
    afterAll(async () => {
      await opened?.close();
    });

    const run = skip ? test.skip : test;

    for (const kind of KINDS) {
      run(`${kind.column}: inList and notIn match the rows a JavaScript filter keeps`, async () => {
        const db = client();
        const listed = [kind.values[0], kind.values[2], kind.values[0]];
        const keeps = (n: number): boolean =>
          listed.some((value) => same(value, kind.values[(n - 1) % 4]));
        const ids = async (where: unknown): Promise<readonly number[]> =>
          (await db.kinds.find({ where: where as never, select: ["id"] }).all("test"))
            .map((row) => row.id)
            .sort((a, b) => a - b);
        const all = Array.from({ length: ROWS }, (_, index) => index + 1);
        const expectedIn = all.filter(keeps);
        expect(expectedIn.length).toBeGreaterThan(0);
        expect(await ids({ [kind.column]: inList(listed) })).toEqual(expectedIn);
        expect(await ids({ [kind.column]: notIn(listed) })).toEqual(all.filter((n) => !keeps(n)));
        // The or of equalities never takes the array path.
        expect(
          await ids(or(listed.map((value) => ({ [kind.column]: eq(value) })) as never)),
        ).toEqual(expectedIn);
        const sql = await db.kinds
          .find({ where: { [kind.column]: inList(listed) } as never, select: ["id"] })
          .all("test")
          .sql();
        expect(sql.text).toContain("= any($1::");
        expect(sql.params).toHaveLength(1);
      });
    }

    run("an empty list, a duplicate and a null in the list", async () => {
      const db = client();
      const ids = async (where: unknown): Promise<readonly number[]> =>
        (await db.kinds.find({ where: where as never, select: ["id"] }).all("test"))
          .map((row) => row.id)
          .sort((a, b) => a - b);
      const all = Array.from({ length: ROWS }, (_, index) => index + 1);
      expect(await ids({ id: inList([]) })).toEqual([]);
      expect(await ids({ id: notIn([]) })).toEqual(all);
      expect(await ids({ id: inList([2, 2, 2]) })).toEqual([2]);
      expect(await ids({ id: notIn([2, 2]) })).toEqual(all.filter((n) => n !== 2));
      // A null column value is in neither list, as with `in` and `not in`.
      expect(await ids({ maybe: inList([1, 3]) })).toEqual([1, 3]);
      expect(await ids({ maybe: notIn([1, 3]) })).toEqual([5, 7]);
      for (const bad of [inList([1, null as never]), notIn([null as never])]) {
        const caught = await db.kinds
          .find({ where: { id: bad } as never, select: ["id"] })
          .all("test")
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(caught).toBeInstanceOf(OkmError);
        expect((caught as OkmError).code).toBe("OKM1121");
      }
    });

    run("the char(3) column compares as a padded character, not as one character", async () => {
      const db = client();
      const found = await db.kinds
        .find({ where: { char: inList(["ab", "cd"]) }, select: ["id"] })
        .all("test");
      expect(found.map((row) => row.id).sort((a, b) => a - b)).toEqual([1, 2, 5, 6]);
    });

    run("update and delete take the same list, and notIn([]) matches every row", async () => {
      const db = client();
      expect(await db.kinds.update({ where: { id: inList([]) }, set: { maybe: 0 } })).toEqual({
        count: 0,
      });
      expect(await db.kinds.update({ where: { id: inList([1, 2]) }, set: { maybe: 7 } })).toEqual({
        count: 2,
      });
      expect(await db.kinds.update({ where: { id: notIn([]) }, set: { maybe: 9 } })).toEqual({
        count: ROWS,
      });
      expect(await db.kinds.delete({ where: { id: notIn([1, 2, 3, 4, 5, 6]) } })).toEqual({
        count: 2,
      });
      await db.kinds.insert([7, 8].map(seedRow) as never);
      expect(await db.kinds.delete({ where: { id: inList([]) } })).toEqual({ count: 0 });
    });

    run("one statement text and one fingerprint for lists of 1, 2, 10, 1000 and 5000", async () => {
      const db = client();
      const seen = new Set<string>();
      const fingerprints = new Set<string>();
      for (const length of [1, 2, 10, 1000, 5000]) {
        const list = Array.from({ length }, (_, index) => index + 1);
        const read = db.kinds.find({ where: { id: inList(list) }, select: ["id"] }).all("test");
        const sql = await read.sql();
        seen.add(sql.text);
        expect(sql.params).toHaveLength(1);
        fingerprints.add((await read.inspect()).plan.fingerprint);
        expect((await read).map((row) => row.id).length).toBe(Math.min(length, ROWS));
      }
      expect(seen.size).toBe(1);
      expect(fingerprints.size).toBe(1);
    });

    run(
      "a list of 100,000 values reads, updates and deletes",
      async () => {
        const db = client();
        const list = Array.from({ length: 100_000 }, (_, index) => index + 1);
        const read = await db.kinds
          .find({ where: { id: inList(list) }, select: ["id"] })
          .all("test");
        expect(read.map((row) => row.id).sort((a, b) => a - b)).toEqual(
          Array.from({ length: ROWS }, (_, index) => index + 1),
        );
        expect(await db.kinds.update({ where: { id: inList(list) }, set: { maybe: 5 } })).toEqual({
          count: ROWS,
        });
        expect(
          await db.kinds.find({ where: { id: notIn(list) }, select: ["id"] }).all("test"),
        ).toEqual([]);
      },
      60_000,
    );
  });
}
