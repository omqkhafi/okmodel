/**
 * `path()` uses the expression index a reader would create for it (FX7 item 3).
 *
 * A path of one object key compiles to `col ->> $n::text`, which an expression index on
 * `(col ->> 'key')` serves. Every other path keeps `col #>> $n::text[]`, which serves an index on
 * `(col #>> '{a,b}')`. Both are bound parameters, so the index is used under the custom plan an
 * unnamed statement gets, and not under a forced generic plan.
 *
 * - index: 100,000 rows, the plan names the index for each shape, and the old SQL does not use the
 *   `->>` index
 * - same rows: the new statement and the old one return the same ids on jsonb and json, for objects,
 *   arrays and scalars, and for keys that look like array indexes or like placeholders
 * - drivers: postgres.js, pg, Bun.sql and PGlite send the statement and find each key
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
  postgresTest,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { open } from "../src/adapters/pg/postgresjs.js";
import { OkmError } from "../src/contracts/error.js";
import { textArray } from "../src/dialects/pg/operator-fit.js";
import { eq, explain, path, schema, t, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

const ROWS = 100_000;

const docs = table("docs", { id: t.integer().primaryKey(), data: t.jsonb<unknown>() });
const docsApp = schema({ casing: "snake", tables: [docs] });

/** Plan lines that name an index, so a failure prints the plan. */
function usesIndex(plan: readonly string[] | null, index: string): boolean {
  return (plan ?? []).some(
    (line) =>
      line.includes(`Index Scan on ${index}`) ||
      line.includes(`Index Only Scan using ${index}`) ||
      line.includes(`Scan using ${index}`) ||
      line.includes(`on ${index}`),
  );
}

/** The plan as text. */
function show(plan: readonly string[] | null): string {
  return (plan ?? []).join("\n");
}

postgresTest(
  gate,
  "path([key]) uses an index on (col ->> 'key') and path([a, b]) one on (col #>> '{a,b}'), on 100,000 rows",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await sql.unsafe(`create table docs (id integer primary key, data jsonb not null)`);
      await sql.unsafe(
        `insert into docs
         select i, jsonb_build_object('email', md5(i::text) || '@example.test',
                                      'a', jsonb_build_object('b', md5((i * 3)::text)))
         from generate_series(1, ${String(ROWS)}) i`,
      );
      await sql.unsafe(`create index docs_email_idx on docs ((data ->> 'email'))`);
      await sql.unsafe(`create index docs_ab_idx on docs ((data #>> '{a,b}'))`);
      await sql.unsafe(`analyze docs`);
      const [counted] = await sql<{ n: string }[]>`select count(*)::text as n from docs`;
      expect(counted?.n).toBe(String(ROWS));

      const pool = open({ url: database.url });
      const db = connect(pool, { schema: docsApp });
      try {
        const [row] = await sql<{ email: string; b: string }[]>`
          select data ->> 'email' as email, data #>> '{a,b}' as b from docs where id = 4242
        `;
        const email = row?.email ?? "";
        const deep = row?.b ?? "";

        // One key: `->>`, bound as text. The index on `(data ->> 'email')` serves it.
        const single = { data: path(["email"], eq(email)) };
        const built = await db.docs.find({ where: single, limit: 5 }).sql();
        expect(built.text).toContain(`(t."data" ->> $1::text)::text = $2`);
        const found = await db.docs.find({ where: single, select: ["id"], limit: 5 });
        expect(found.map((r) => r.id)).toEqual([4242]);
        const singlePlan = await explain(db.docs, db.docs.find({ where: single, limit: 5 }));
        expect(usesIndex(singlePlan.plan, "docs_email_idx"), show(singlePlan.plan)).toBe(true);

        // Two keys: `#>>`, bound as text[]. The index on `(data #>> '{a,b}')` serves it.
        const nested = { data: path(["a", "b"], eq(deep)) };
        const nestedBuilt = await db.docs.find({ where: nested, limit: 5 }).sql();
        expect(nestedBuilt.text).toContain(`(t."data" #>> $1::text[])::text = $2`);
        const nestedFound = await db.docs.find({ where: nested, select: ["id"], limit: 5 });
        expect(nestedFound.map((r) => r.id)).toEqual([4242]);
        const nestedPlan = await explain(db.docs, db.docs.find({ where: nested, limit: 5 }));
        expect(usesIndex(nestedPlan.plan, "docs_ab_idx"), show(nestedPlan.plan)).toBe(true);

        // The old single-key statement did not use the `->>` index: it is a different operator.
        const old = await sql.unsafe(
          `explain select id from docs where (data #>> $1::text[])::text = $2`,
          [textArray(["email"], "path"), email],
        );
        const oldPlan = old.map((line) => String(line["QUERY PLAN"]));
        expect(usesIndex(oldPlan, "docs_email_idx"), show(oldPlan)).toBe(false);
        expect(oldPlan.some((line) => line.includes("Seq Scan on docs"))).toBe(true);

        // A forced generic plan sees `$1` where the index has `'email'`, so no expression index
        // serves either form. The docs say so.
        await sql.begin(async (tx) => {
          await tx.unsafe(`set local plan_cache_mode = force_generic_plan`);
          await tx.unsafe(
            `prepare by_email(text, text) as
             select id from docs where (data ->> $1::text)::text = $2`,
          );
          const generic = await tx.unsafe(`explain execute by_email('email', '${email}')`);
          const lines = generic.map((line) => String(line["QUERY PLAN"]));
          expect(usesIndex(lines, "docs_email_idx"), show(lines)).toBe(false);
        });
      } finally {
        await db.close();
        await pool.close();
      }
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

/**
 * Keys that stress the choice and the binding: plain names, keys `#>>` reads as an array index
 * (`0`, `-1`, `00`, `+0`, a leading blank), and keys with the characters a driver or the SQL
 * text might treat as syntax.
 */
const KEYS = [
  "plain",
  "0",
  "-1",
  "00",
  "+0",
  " 0",
  "0 ",
  "0e0",
  "it's",
  "back\\slash",
  "what?",
  "?",
  "$1",
  'say "hi"',
  "a,b",
  "{x}",
] as const;

/** One json document per row: an object under each key, an array, scalars, and a nested object. */
function documents(): readonly { readonly id: number; readonly doc: unknown }[] {
  const rows: { id: number; doc: unknown }[] = KEYS.map((key, index) => ({
    id: index + 1,
    doc: { [key]: "v", other: "w" },
  }));
  rows.push({ id: 101, doc: ["v", "w", "v"] });
  rows.push({ id: 102, doc: "v" });
  rows.push({ id: 103, doc: 5 });
  rows.push({ id: 105, doc: { a: { b: "v" } } });
  rows.push({ id: 106, doc: [{ k: "v" }, ["v"]] });
  return rows;
}

postgresTest(
  gate,
  "path returns the rows the old #>> statement returned, on jsonb and json, for every key",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await sql.unsafe(
        `create table pairs (id integer primary key, jb jsonb not null, js json not null)`,
      );
      for (const { id, doc } of documents()) {
        const text = JSON.stringify(doc);
        await sql`insert into pairs (id, jb, js) values (${id}, ${text}::text::jsonb, ${text}::text::json)`;
      }
      const bothTable = table("pairs", {
        id: t.integer().primaryKey(),
        jb: t.jsonb<unknown>(),
        js: t.json<unknown>(),
      });
      const pool = open({ url: database.url });
      const db = connect(pool, { schema: schema({ casing: "snake", tables: [bothTable] }) });
      try {
        const shapes: readonly (readonly string[])[] = [...KEYS.map((key) => [key]), ["a", "b"]];
        let compared = 0;
        for (const segments of shapes) {
          for (const column of ["jb", "js"] as const) {
            const old = await sql.unsafe(
              `select id from pairs where (${column} #>> $1::text[])::text = $2 order by id`,
              [textArray(segments, "path"), "v"],
            );
            const now = await db.pairs.find({
              where: { [column]: path(segments, eq("v")) },
              select: ["id"],
              orderBy: { id: "asc" },
              limit: 1000,
            });
            // Every shape selects something, so equal is not equal-and-empty.
            expect(old.length, `${column} ${JSON.stringify(segments)}`).toBeGreaterThan(0);
            expect(
              now.map((row) => row.id),
              `${column} ${JSON.stringify(segments)}`,
            ).toEqual(old.map((row) => Number(row.id)));
            compared += 1;
          }
        }
        expect(compared).toBe(shapes.length * 2);
        // The array row is found by `0` only through `#>>`, which the single-key rule keeps.
        const arrayRow = await db.pairs.find({
          where: { jb: path(["0"], eq("v")) },
          select: ["id"],
          orderBy: { id: "asc" },
          limit: 1000,
        });
        expect(arrayRow.map((row) => row.id)).toContain(101);
        // An empty segment is refused, as it was.
        let refused: unknown;
        try {
          await db.pairs.find({ where: { jb: path([""], eq("v")) }, limit: 1 });
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeInstanceOf(OkmError);
        expect((refused as OkmError).code).toBe("OKM1122");
      } finally {
        await db.close();
        await pool.close();
      }
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

/** The ids `#>>` selects with `'v'` at `key`, worked out from the document. */
function expectedIds(key: readonly string[]): number[] {
  const text = (value: unknown): string | undefined =>
    value === null || value === undefined
      ? undefined
      : typeof value === "string"
        ? value
        : JSON.stringify(value);
  const at = (doc: unknown, step: string): unknown => {
    if (Array.isArray(doc)) {
      // `#>>` reads the step with strtol: blanks, a sign, then digits and nothing else.
      if (!/^\s*[+-]?\d+$/.test(step)) return undefined;
      const index = Number.parseInt(step.trim(), 10);
      return doc[index < 0 ? doc.length + index : index];
    }
    if (doc !== null && typeof doc === "object") return (doc as Record<string, unknown>)[step];
    return undefined;
  };
  return documents()
    .filter(({ doc }) => text(key.reduce<unknown>((value, step) => at(value, step), doc)) === "v")
    .map(({ id }) => id);
}

const keyed = table("keyed", { id: t.integer().primaryKey(), data: t.jsonb<unknown>() });
const keyedApp = schema({ casing: "snake", tables: [keyed] });

for (const driver of DRIVERS) {
  describe(`${driver} path`, () => {
    const skip = !driverRuns(driver) || (driver !== "PGlite" && !gate.run);
    let opened: Opened<typeof keyedApp> | undefined;
    const client = (): Opened<typeof keyedApp>["db"] => {
      if (opened === undefined) throw new Error("client is not open");
      return opened.db;
    };

    beforeAll(async () => {
      if (skip) return;
      opened = await openClient(driver as DriverName, keyedApp);
      await opened.db.keyed.insert(documents().map(({ id, doc }) => ({ id, data: doc })));
    }, 60_000);
    afterAll(async () => {
      await opened?.close();
    });

    const run = skip ? test.skip : test;

    run(
      "one key is sent as ->> and finds what #>> finds, whatever characters the key holds",
      async () => {
        for (const key of KEYS) {
          const query = client().keyed.find({
            where: { data: path([key], eq("v")) },
            select: ["id"],
            orderBy: { id: "asc" },
            limit: 1000,
          });
          const text = (await query.sql()).text;
          const arrayIndex = /^\s*[+-]?\d+$/.test(key);
          expect(text, key).toContain(
            arrayIndex
              ? `(t."data" #>> $1::text[])::text = $2`
              : `(t."data" ->> $1::text)::text = $2`,
          );
          expect(
            (await query).map((row) => row.id),
            key,
          ).toEqual(expectedIds([key]));
        }
      },
    );

    run("two keys are sent as #>>", async () => {
      const query = client().keyed.find({
        where: { data: path(["a", "b"], eq("v")) },
        select: ["id"],
        limit: 10,
      });
      expect((await query.sql()).text).toContain(`(t."data" #>> $1::text[])::text = $2`);
      expect((await query).map((row) => row.id)).toEqual([105]);
    });

    run("a number or a flag still compares with its cast", async () => {
      const rows = await client().keyed.find({
        where: { data: path(["n"], eq(7)) },
        select: ["id"],
        limit: 10,
      });
      expect(rows).toEqual([]);
      const text = (
        await client()
          .keyed.find({ where: { data: path(["n"], eq(7)) }, limit: 1 })
          .sql()
      ).text;
      expect(text).toContain(`(t."data" ->> $1::text)::numeric = $2`);
    });
  });
}
