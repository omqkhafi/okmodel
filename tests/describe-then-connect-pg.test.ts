/**
 * `connect(app)` after `describe(app)`, against the hash `okm_meta` holds.
 *
 * The startup flow of a service that describes its schema and then connects. `connect()` compiles
 * its own catalog, so it passes with or without the fix in `describe`; the test pins the flow.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { catalogHash } from "../src/contracts/catalog/document.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { add } from "../src/dialects/pg/expr/index.js";
import { sealGenerated } from "../src/dialects/pg/generated-print.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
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
