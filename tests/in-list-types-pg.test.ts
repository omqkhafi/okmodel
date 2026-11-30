/**
 * `inList` and `notIn` on an enum, a domain, citext, and the three bigint modes, in each namespace.
 *
 * A list on a plain column is one array parameter. A list on an aggregate keeps one parameter per
 * value. A column of a related table is plain. The same two operators run in order and reversed on
 * one client for a read, an `update` and a `delete`.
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
import { citext as citextExtension } from "../src/dialects/pg/ext/citext.js";
import {
  bigint,
  boolean,
  citext,
  domain,
  enum as pgEnum,
  has,
  inList,
  integer,
  many,
  notIn,
  schema,
  table,
  text,
} from "../src/dialects/pg/index.js";

const COLORS = ["red", "green", "blue", "amber"] as const;
const WORDS = ["a", "bb", "ccc", "dddd"] as const;

const shades = table(
  "shades",
  {
    id: integer().primaryKey(),
    color: pgEnum("shade_color", COLORS),
    word: domain("short_text", text(), "length(value) < 10"),
    bigString: bigint(),
    bigNumber: bigint({ as: "number" }),
    flag: boolean(),
  },
  { relations: { parts: many("parts", "shadeId") } },
);
const parts = table("parts", {
  id: integer().primaryKey(),
  shadeId: integer().references("shades", { onDelete: "cascade" }),
  qty: integer(),
});
const app = schema({ casing: "snake", tables: [shades, parts] });

const cites = table("cites", { id: integer().primaryKey(), name: citext() });
const citeApp = schema({ casing: "snake", tables: [cites], extensions: [citextExtension()] });

const ROWS = 8;
const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

const seedRow = (n: number): Record<string, unknown> => ({
  id: n,
  color: COLORS[(n - 1) % 4],
  word: WORDS[(n - 1) % 4],
  bigString: String(10 ** 12 + ((n - 1) % 4)),
  bigNumber: 10 ** 12 + ((n - 1) % 4),
  flag: false,
});
/** Shade 1 has two parts of 1, shade 2 has one of 2, shade 3 has two of 2. */
const PARTS = [
  { id: 1, shadeId: 1, qty: 1 },
  { id: 2, shadeId: 1, qty: 1 },
  { id: 3, shadeId: 2, qty: 2 },
  { id: 4, shadeId: 3, qty: 2 },
  { id: 5, shadeId: 3, qty: 2 },
];
const all = Array.from({ length: ROWS }, (_, index) => index + 1);

type Shades = Opened<typeof app>["db"];
const idsOf = async (db: Shades, where: unknown): Promise<readonly number[]> =>
  (await db.shades.find({ where: where as never, select: ["id"] }).all("test"))
    .map((row) => row.id)
    .sort((a, b) => a - b);

const caughtOf = (pending: Promise<unknown>): Promise<unknown> =>
  pending.then(
    () => undefined,
    (error: unknown) => error,
  );

const available = (driver: DriverName): boolean =>
  driverRuns(driver) && (driver === "PGlite" || gate.run);

type Column = {
  readonly name: string;
  readonly field: "color" | "word" | "bigString" | "bigNumber";
  /** The element type of the array parameter, or `undefined` for one parameter per value. */
  readonly cast: string | undefined;
  readonly refused?: unknown;
};

const form = (column: Column): string =>
  column.cast === undefined ? "keeps one parameter per value" : "is one array parameter";

const COLUMNS: readonly Column[] = [
  { name: "enum", field: "color", cast: undefined, refused: "purple" },
  { name: "domain over text", field: "word", cast: undefined },
  { name: "bigint string mode", field: "bigString", cast: "bigint", refused: "x" },
  { name: "bigint number mode", field: "bigNumber", cast: "bigint", refused: "x" },
];

for (const driver of DRIVERS) {
  for (const namespace of ["public", "other"] as const) {
    describe(`${driver} in ${namespace === "public" ? "public" : "another namespace"}`, () => {
      let opened: Opened<typeof app> | undefined;
      const db = (): Shades => {
        if (opened === undefined) throw new Error("client is not open");
        return opened.db;
      };
      beforeAll(async () => {
        if (!available(driver)) return;
        opened = await openClient(driver, app, { namespace });
        await opened.db.shades.insert(
          Array.from({ length: ROWS }, (_, index) => seedRow(index + 1)) as never,
        );
        await opened.db.parts.insert(PARTS as never);
      }, 60_000);
      afterAll(async () => {
        await opened?.close();
      });
      const run = available(driver) ? test : test.skip;
      const where = namespace === "public" ? "in public" : "in another namespace";

      for (const column of COLUMNS) {
        const listed = [
          seedRow(1)[column.field],
          seedRow(3)[column.field],
          seedRow(1)[column.field],
        ];
        const keeps = (n: number): boolean =>
          listed.some((value) => value === seedRow(n)[column.field]);

        run(
          `${column.name} ${where}: inList ${form(column)} and matches a JavaScript filter`,
          async () => {
            expect(await idsOf(db(), { [column.field]: inList(listed as never) })).toEqual(
              all.filter(keeps),
            );
            const sql = await db()
              .shades.find({
                where: { [column.field]: inList(listed as never) } as never,
                select: ["id"],
              })
              .all("test")
              .sql();
            if (column.cast === undefined) {
              expect(sql.text).toContain(" in ($1, $2, $3)");
              expect(sql.params).toHaveLength(3);
            } else {
              expect(sql.text).toContain(`= any($1::${column.cast}[])`);
              expect(sql.params).toHaveLength(1);
            }
          },
        );

        run(
          `${column.name} ${where}: notIn ${form(column)} and matches a JavaScript filter`,
          async () => {
            expect(await idsOf(db(), { [column.field]: notIn(listed as never) })).toEqual(
              all.filter((n) => !keeps(n)),
            );
            const sql = await db()
              .shades.find({
                where: { [column.field]: notIn(listed as never) } as never,
                select: ["id"],
              })
              .all("test")
              .sql();
            expect(sql.text).toContain(
              column.cast === undefined ? " not in ($1, $2, $3)" : `<> all($1::${column.cast}[])`,
            );
          },
        );

        run(`${column.name} ${where}: an empty list, a null, and a refused value`, async () => {
          expect(await idsOf(db(), { [column.field]: inList([]) })).toEqual([]);
          expect(await idsOf(db(), { [column.field]: notIn([]) })).toEqual(all);
          for (const operand of [inList([null as never]), notIn([null as never])]) {
            const error = await caughtOf(
              db()
                .shades.find({ where: { [column.field]: operand } as never, select: ["id"] })
                .all("test"),
            );
            expect(error).toBeInstanceOf(OkmError);
            expect((error as OkmError).code).toBe("OKM1121");
          }
          if (column.refused === undefined) return;
          for (const operand of [
            inList([column.refused as never]),
            notIn([column.refused as never]),
          ]) {
            const error = await caughtOf(
              db()
                .shades.find({ where: { [column.field]: operand } as never, select: ["id"] })
                .all("test"),
            );
            expect(error).toBeInstanceOf(OkmError);
            expect((error as OkmError).kind).toBe("invalid");
          }
        });
      }

      run(
        `a domain over text ${where}: a value longer than the check allows is compared, not refused`,
        async () => {
          const long = "x".repeat(20);
          const viaList = await caughtOf(
            db()
              .shades.find({ where: { word: inList([long]) } as never, select: ["id"] })
              .all("test"),
          );
          const viaEq = await caughtOf(
            db()
              .shades.find({ where: { word: long } as never, select: ["id"] })
              .all("test"),
          );
          // A comparison does not check the value against the domain, and the list is not cast to it.
          expect(viaEq).toBeUndefined();
          expect(viaList).toBeUndefined();
        },
      );

      run(
        `a column of a related table ${where}: has() with inList is one array parameter`,
        async () => {
          const pred = (n: number) => PARTS.some((part) => part.shadeId === n && part.qty === 2);
          expect(await idsOf(db(), { parts: has({ qty: inList([2, 3]) }) })).toEqual(
            all.filter(pred),
          );
          const sql = await db()
            .shades.find({
              where: { parts: has({ qty: inList([2, 3]) }) } as never,
              select: ["id"],
            })
            .all("test")
            .sql();
          expect(sql.text).toContain("= any($1::integer[])");
        },
      );

      run(`an aggregate ${where}: having with inList keeps one parameter per value`, async () => {
        const read = db().parts.aggregate({
          groupBy: ["shadeId"],
          having: { count: inList([2, 3]) },
          orderBy: { shadeId: "asc" },
          limit: 10,
        } as never);
        const rows = (await read) as readonly { shadeId: number }[];
        expect(rows.map((row) => row.shadeId)).toEqual([1, 3]);
        const sql = await (read as unknown as { sql(): Promise<{ text: string }> }).sql();
        expect(sql.text).toContain("in ($");
        expect(sql.text).not.toContain("any(");
      });
    });
  }

  describe(`${driver} inList and notIn in order and reversed on one client`, () => {
    let opened: Opened<typeof app> | undefined;
    beforeAll(async () => {
      if (!available(driver)) return;
      opened = await openClient(driver, app);
    }, 60_000);
    afterAll(async () => {
      await opened?.close();
    });
    const run = available(driver) ? test : test.skip;

    const STEPS: readonly {
      readonly title: string;
      readonly where: unknown;
      readonly keeps: (n: number) => boolean;
    }[] = [
      { title: "inList([1, 2])", where: { id: inList([1, 2]) }, keeps: (n) => n <= 2 },
      { title: "notIn([1, 2])", where: { id: notIn([1, 2]) }, keeps: (n) => n > 2 },
      { title: "inList([1, 2, 3])", where: { id: inList([1, 2, 3]) }, keeps: (n) => n <= 3 },
      { title: "notIn([3])", where: { id: notIn([3]) }, keeps: (n) => n !== 3 },
      { title: "inList([])", where: { id: inList([]) }, keeps: () => false },
      { title: "notIn([])", where: { id: notIn([]) }, keeps: () => true },
    ];

    for (const [label, steps] of [
      ["inList then notIn then inList of another length", STEPS],
      ["the reverse: notIn([]) down to inList([1, 2])", [...STEPS].reverse()],
    ] as const) {
      run(`${label}: find, update and delete read their own rows`, async () => {
        const db = (opened as Opened<typeof app>).db;
        await db.shades.delete({ where: { id: notIn([]) } });
        await db.shades.insert(
          Array.from({ length: ROWS }, (_, index) => seedRow(index + 1)) as never,
        );
        for (const step of steps) {
          const expected = all.filter(step.keeps);
          expect(await idsOf(db, step.where), `find ${step.title}`).toEqual(expected);
        }
        for (const step of steps) {
          const expected = all.filter(step.keeps);
          const written = await db.shades.update({
            where: step.where as never,
            set: { flag: true },
          });
          expect(written, `update ${step.title}`).toEqual({ count: expected.length });
          expect(await idsOf(db, { flag: true }), `update ${step.title} flagged`).toEqual(expected);
          await db.shades.update({ where: { flag: true }, set: { flag: false } });
        }
        for (const step of steps) {
          const expected = all.filter(step.keeps);
          const removed = await db.shades.delete({ where: step.where as never });
          expect(removed, `delete ${step.title}`).toEqual({ count: expected.length });
          expect(await idsOf(db, { flag: false }), `delete ${step.title} left`).toEqual(
            all.filter((n) => !step.keeps(n)),
          );
          await db.shades.insert(expected.map(seedRow) as never);
        }
      });
    }
  });

  const citeRun = driver === "PGlite" || !available(driver) ? test.skip : test;
  const citeSkip = driver === "PGlite" ? " (skipped: the PGlite build here loads no citext)" : "";
  citeRun(
    `${driver} citext: inList and notIn are one array parameter and ignore case${citeSkip}`,
    async () => {
      const opened = await openClient(driver, citeApp, { namespace: "public" });
      try {
        const db = opened.db;
        await db.cites.insert(
          ["Alpha", "beta", "GAMMA", "delta"].map((name, index) => ({
            id: index + 1,
            name,
          })) as never,
        );
        const ids = async (where: unknown) =>
          (await db.cites.find({ where: where as never, select: ["id"] }).all("t"))
            .map((row) => row.id)
            .sort((a, b) => a - b);
        expect(await ids({ name: inList(["alpha", "BETA"]) })).toEqual([1, 2]);
        expect(await ids({ name: notIn(["alpha", "BETA"]) })).toEqual([3, 4]);
        const sql = await db.cites
          .find({ where: { name: inList(["alpha"]) } as never, select: ["id"] })
          .all("t")
          .sql();
        expect(sql.text).toContain("= any($1::citext[])");
      } finally {
        await opened.close();
      }
    },
  );
}
