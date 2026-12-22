/**
 * The upgrade of a plain watched table on a live database: the triggers gain
 * transition tables in place, so the whole plan is expand.
 */

import { expect } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { watch } from "../src/runtime/pg/watch.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const gate = await loadPostgresGate();

postgresTest(
  gate,
  "a plain watched table upgrades from the old triggers with expand steps only",
  async () => {
    const orders = table("orders", { id: t.integer().primaryKey() }, { watch: watch() });
    const after = schema({ casing: "snake", tables: [orders] }).catalog;
    // What 0.12.2 declared: no transition tables on insert, update, or delete.
    const before = catalog(
      after.objects.map((object) => {
        if (object.kind === "trigger") {
          const { referencing: _referencing, ...definition } = object.definition;
          return { ...object, definition };
        }
        if (object.kind !== "function") return object;
        return {
          ...object,
          definition: {
            ...object.definition,
            body: "begin\n  perform pg_notify('okm_w_orders', '');\n  return null;\nend",
          },
        };
      }),
    );
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      for (const statement of renderCatalog(before, "public")) await sql.unsafe(statement);
      const oids = () =>
        sql.unsafe(`select oid::int from pg_trigger where not tgisinternal order by tgname`);
      const old = await oids();
      const plan = planMigration({ before, after, name: "upgrade" });
      expect(plan.steps.map((step) => step.class)).toEqual(plan.steps.map(() => "expand"));
      expect(plan.steps.filter((step) => step.kind === "replace-trigger")).toHaveLength(3);
      await sql.begin(async (tx) => {
        for (const step of plan.steps) await tx.unsafe(step.sql);
      });
      expect(await oids()).toEqual(old);
      await sql.unsafe(`insert into orders values (1)`);
      await sql.unsafe(`update orders set id = 2 where id = 1`);
      await sql.unsafe(`delete from orders`);
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
);
