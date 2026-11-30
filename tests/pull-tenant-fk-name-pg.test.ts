/**
 * A tenant table's foreign key with a name of its own survives pull and baseline.
 *
 * `rlsTenancy` and `columnTenancy` widen a foreign key with the tenant key, and the generated name
 * lists that key. A key named `notes_owner` is not the generated name. Pull wrote the tenant table
 * with `.references()`, which regenerates the name, so the pulled project planned a rename on
 * baseline. Each test is the closed loop with a baseline on the pulled project.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Tenancy = "rlsTenancy" | "columnTenancy";

/** The owners table, and the foreign key `notes` declares under the name `notes_owner`. */
type Shape = { readonly owners: string; readonly key: string };

/** An identity column is not pulled when it is one of several key columns, so the keys are plain columns. */
const SINGLE: Shape = {
  owners: `table("owners", { id: t.bigint().primaryKey() })`,
  // A foreign key written in `foreignKeys` is not widened, so each one lists the tenant key itself.
  key: `{ columns: ["ownerId", "tenantId"], references: { table: "owners", columns: ["id", "tenantId"] } }`,
};
const SEVERAL: Shape = {
  owners: `table("owners", { org: t.integer(), id: t.bigint() }, { primaryKey: ["org", "id"] })`,
  key: `{ columns: ["org", "ownerId", "tenantId"], references: { table: "owners", columns: ["org", "id", "tenantId"] } }`,
};
const CASCADE: Shape = {
  owners: SINGLE.owners,
  key: `{ columns: ["ownerId", "tenantId"], references: { table: "owners", columns: ["id", "tenantId"] }, onDelete: "cascade" }`,
};

/** A schema with one tenant table whose foreign key is declared under a name of its own. */
function program(tenancy: Tenancy, shape: Shape): string {
  return `import { schema, table, t } from "okmodel/pg";
import { ${tenancy} } from "okmodel/tenancy";

const owners = ${shape.owners};

const notes = table(
  "notes",
  { id: t.bigint().primaryKey(), ownerId: t.bigint().nullable(), org: t.integer().nullable() },
  { foreignKeys: () => ({ notes_owner: ${shape.key} }) },
);

export default schema({
  tables: [owners, notes],
  tenancy: ${tenancy}({ key: "tenantId", type: "uuid" }),
});
`;
}

/** The closed loop with a baseline, then the constraint name the pulled project left in place. */
async function loop(tenancy: Tenancy, shape: Shape): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    const outcome = await closedLoop(program(tenancy, shape), database.url, { baseline: true });
    if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    const names = await sql.unsafe<{ conname: string }[]>(
      `select conname from pg_constraint where conrelid = 'notes'::regclass and contype = 'f'`,
    );
    expect(names.map((row) => row.conname)).toEqual(["notes_owner"]);
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

postgresTest(
  gate,
  "rlsTenancy: a named foreign key on one column is pulled and baselines with no rename",
  () => loop("rlsTenancy", SINGLE),
  240_000,
);

postgresTest(
  gate,
  "rlsTenancy: a named foreign key on several columns is pulled and baselines with no rename",
  () => loop("rlsTenancy", SEVERAL),
  240_000,
);

postgresTest(
  gate,
  "rlsTenancy: a named foreign key with on delete cascade is pulled and baselines with no rename",
  () => loop("rlsTenancy", CASCADE),
  240_000,
);

postgresTest(
  gate,
  "columnTenancy: a named foreign key on one column is pulled and baselines with no rename",
  () => loop("columnTenancy", SINGLE),
  240_000,
);

postgresTest(
  gate,
  "columnTenancy: a named foreign key on several columns is pulled and baselines with no rename",
  () => loop("columnTenancy", SEVERAL),
  240_000,
);

postgresTest(
  gate,
  "columnTenancy: a named foreign key with on delete cascade is pulled and baselines with no rename",
  () => loop("columnTenancy", CASCADE),
  240_000,
);
