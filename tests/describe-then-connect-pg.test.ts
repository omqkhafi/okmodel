/**
 * `connect(app)` against the hash `okm_meta` holds, after the schema value was read before.
 *
 * The startup flow of a service that describes its schema and then connects, and of one that
 * opens two clients. `connect()` compiles its own catalog from what `schema()` was built from, so
 * an earlier compile must leave that as it was.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { catalog } from "../src/contracts/catalog/build.js";
import { catalogHash } from "../src/contracts/catalog/document.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { add } from "../src/dialects/pg/expr/index.js";
import { sealGenerated } from "../src/dialects/pg/generated-print.js";
import { sequence } from "../src/dialects/pg/seq/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { describe } from "../src/tooling/migrate/schema-api.js";

const gate = await loadPostgresGate();

function held() {
  return schema({
    tables: [
      table("items", {
        id: t.integer().primaryKey(),
        a: t.integer(),
        b: t.integer(),
        total: t.integer().generated((c) => add(c.a!, c.b!)),
      }),
    ],
  });
}

postgresTest(
  gate,
  "connect() accepts a schema that was described first",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const reference = held();
      sealGenerated(reference.catalog);
      const hash = catalogHash(reference.catalog);
      await sql.unsafe(
        `create table okm_meta (id text primary key, catalog_hash text not null, migration_id text not null)`,
      );
      await sql.unsafe(`insert into okm_meta values ('head', '${hash}', '0001')`);
      const empty = mkdtempSync(join(tmpdir(), "okm-catalog-"));
      writeFileSync(join(empty, "namespace"), `${schemaName}\n`);

      const app = held();
      describe(app);
      const db = connect(primaryUrl(), {
        schema: app,
        searchPath: schemaName,
        max: 1,
        catalogDir: empty,
      });
      await db.connected;
      await db.close();
    });
  },
  30_000,
);

function numbered() {
  return schema({
    tables: [
      table("items", {
        id: t.integer().primaryKey(),
        num: sequence({ start: 1000 }).column(),
      }),
    ],
  });
}

for (const described of [false, true]) {
  const name = described ? "after describe()" : "one after the other";
  postgresTest(
    gate,
    `two clients of one schema with a sequence column connect ${name}`,
    async () => {
      await withPostgresSchema(async (sql, schemaName) => {
        // What `okm migrate apply` leaves: the plan's objects and the hash of a first read.
        const migrated = numbered().catalog;
        const plan = planMigration({
          before: catalog([]),
          after: migrated,
          schema: schemaName,
          name: "apply",
        });
        for (const step of plan.steps) await sql.unsafe(step.sql);
        await sql.unsafe(
          `create table okm_meta (id text primary key, catalog_hash text not null, migration_id text not null)`,
        );
        await sql.unsafe(
          `insert into okm_meta values ('head', '${catalogHash(migrated)}', '0001')`,
        );
        const empty = mkdtempSync(join(tmpdir(), "okm-catalog-"));
        writeFileSync(join(empty, "namespace"), `${schemaName}\n`);

        const app = numbered();
        if (described) describe(app);
        const options = { schema: app, searchPath: schemaName, max: 1, catalogDir: empty };
        const first = connect(primaryUrl(), options);
        await first.connected;
        const second = connect(primaryUrl(), options);
        await second.connected;
        await first.close();
        await second.close();
      });
    },
    30_000,
  );
}
