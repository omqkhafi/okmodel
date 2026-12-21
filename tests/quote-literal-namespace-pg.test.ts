/**
 * A schema, table or sequence name never leaves its string literal.
 *
 * Five places put a name between single quotes by hand: the live catalog-hash lookup of an
 * external table (`liveHash`), the `setval` of reference rows, the `nextval` default of a sequence
 * column and of an imported serial column, and the `pg_notify` channel of a watch trigger. A name
 * such as `x' || (select current_user) || '` closed the quote and ran. Each now goes through
 * `quoteLiteral`. The text verifys need no database; the Postgres checks use a name that raises
 * division by zero if any part of it runs.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { quoteLiteral } from "../src/dialects/pg/quote.js";
import { sequence } from "../src/dialects/pg/seq/index.js";
import { watch } from "../src/runtime/pg/watch.js";
import { assertLiveExternal, snapshotFromCatalog } from "../src/tooling/migrate/export.js";
import { placeCatalog } from "../src/dialects/pg/place-catalog.js";
import { readReference, referenceInserts } from "../src/tooling/migrate/reference.js";
import { stampOwnership } from "../src/dialects/pg/owner.js";
import { external } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { loadStringsOff, stringsTest } from "../packages/harness/src/strings-off.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const gate = await loadPostgresGate();
const stringsOff = await loadStringsOff(gate);

/** The payload from the audit: it reads the current role if it runs. */
const HOSTILE = "x' || (select current_user) || '";
/** The same shape, raising division by zero (`22012`) if any part of it runs. */
const BOOM = "x' || (1/0)::text || '";
/** Ends in a real relation name, so the old text got past the `::regclass` cast and failed on the call. */
const TAIL = "x' || (1/0)::text || 'public";

/** Every `'` of the value is doubled, so the value cannot end its literal. */
function insideOneLiteral(sqlText: string, value: string): void {
  expect(sqlText).toContain(quoteLiteral(value));
  expect(sqlText).not.toContain(`'${value}`);
}

test("reference setval quotes the schema and the sequence as one literal", () => {
  const app = schema({
    tables: [
      table(
        "ids",
        { id: t.identity(), label: t.text() },
        { requiredRows: { key: "id", rows: [{ id: 40, label: "seed" }] } },
      ),
    ],
  });
  const statements = referenceInserts(readReference(app.tables, app.casing, app.catalog), HOSTILE);
  const setval = statements[1] ?? "";
  expect(setval).toContain(`setval(${quoteLiteral(`${HOSTILE}.ids_id_seq`)}, s.v, true)`);
  expect(setval).toContain(
    `pg_sequence_last_value(${quoteLiteral(`${HOSTILE}.ids_id_seq`)}::regclass)`,
  );
  insideOneLiteral(setval, `${HOSTILE}.ids_id_seq`);
});

test("a name without a quote keeps the exact text it had", () => {
  const app = schema({
    tables: [
      table("ids", { id: t.identity() }, { requiredRows: { key: "id", rows: [{ id: 40 }] } }),
    ],
  });
  const statements = referenceInserts(
    readReference(app.tables, app.casing, app.catalog),
    "billing",
  );
  expect(statements[1]).toContain("setval('billing.ids_id_seq', s.v, true)");
  expect(statements[1]).toContain("pg_sequence_last_value('billing.ids_id_seq'::regclass)");
});

test("a native sequence column default quotes the sequence name", () => {
  const hostile = table("it's", { number: sequence({ start: 10 }).column() });
  const built = schema({ tables: [hostile] });
  const column = built.catalog.objects.find(
    (object) => object.kind === "column" && object.identity.name === "number",
  );
  if (column?.kind !== "column") throw new Error("expected the number column");
  expect(column.definition.defaultExpression).toBe("nextval('it''s_number_seq'::regclass)");
});

test("a watch trigger body quotes the channel", () => {
  const hostile = table("it's", { id: t.integer().primaryKey() }, { watch: watch() });
  const built = schema({ tables: [hostile] });
  const fn = built.catalog.objects.find(
    (object) => object.kind === "function" && object.identity.name.startsWith("okm_watch_"),
  );
  if (fn?.kind !== "function") throw new Error("expected the watch function");
  expect(fn.definition.body).toContain("perform pg_notify('okm_w_it''s', '');");
});

postgresTest(
  gate,
  "a hostile namespace does not run while a live external table is checked",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      const [who] = await sql<{ name: string }[]>`select current_user as name`;
      const user = who?.name ?? "";
      for (const [label, namespace] of [
        ["reads the role", HOSTILE],
        ["divides by zero", BOOM],
      ] as const) {
        // The old text resolved `x<role>.okm_meta`; give that schema a meta table so a break-out is visible.
        await sql.unsafe(`create schema if not exists "x${user}"`);
        await sql.unsafe(
          `create table if not exists "x${user}".okm_meta (id text, catalog_hash text)`,
        );
        const outside = table("outside", { id: t.uuid().primaryKey() });
        // The owning project exports the snapshot; the consuming project sees the table as external.
        const owner = placeCatalog(schema({ tables: [outside] }).catalog, namespace, new Map());
        const snapshot = snapshotFromCatalog(owner, namespace);
        const stamped = stampOwnership(
          placeCatalog(schema({ tables: [external(outside)] }).catalog, namespace, new Map()),
          new Map([["outside", "external"]]),
        );
        const loaded: Parameters<typeof assertLiveExternal>[2][number] = {
          path: "outside.okm.json",
          snapshot,
        };
        let refused: unknown;
        try {
          await assertLiveExternal(database.url, stamped, [loaded]);
        } catch (error) {
          refused = error;
        }
        // The relation is absent, so the answer is OKM1841. A raised 22012 or 42P01 means the name ran.
        expect(`${label}: ${(refused as OkmError | undefined)?.code}`).toBe(`${label}: OKM1841`);
      }
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

for (const setting of ["on", "off"] as const) {
  stringsTest(
    gate,
    stringsOff,
    setting,
    `a hostile schema and sequence do not run in setval with standard_conforming_strings ${setting}`,
    async () => {
      const database = await createIsolatedDatabase();
      const sql = openPostgres(database.url);
      try {
        await sql.unsafe(`set standard_conforming_strings = ${setting}`);
        const app = schema({
          tables: [
            table("ids", { id: t.identity() }, { requiredRows: { key: "id", rows: [{ id: 40 }] } }),
          ],
        });
        const statements = referenceInserts(
          readReference(app.tables, app.casing, app.catalog),
          TAIL,
        );
        await sql.unsafe(`create sequence public.ids_id_seq`);
        await sql.unsafe(`create schema "${TAIL}"`);
        await sql.unsafe(
          `create table "${TAIL}"."ids" (id integer generated by default as identity primary key)`,
        );
        let refused: unknown;
        try {
          for (const statement of statements) await sql.unsafe(statement);
        } catch (error) {
          refused = error;
        }
        // The name is one string that is not a relation: 42602. A 22012 or 42883 means it ran as SQL.
        expect((refused as { code?: string } | undefined)?.code).toBe("42602");
      } finally {
        await sql.end({ timeout: 5 });
        await database.close();
      }
    },
    60_000,
  );
}
