/**
 * Every key type `rlsTenancy` accepts passes the first-use policy check.
 *
 * The check compares the policy text PostgreSQL stores with the text the
 * runtime prints. PostgreSQL drops the cast on a `text` key, so the printed
 * text for that type has to be the stored one. Three proofs for uuid, text,
 * int, and bigint:
 *
 * - the stored `USING` and `WITH CHECK` text equals the printed text, on this
 *   major;
 * - the first scoped statement on postgres.js, node-postgres, Bun.sql, and
 *   PGlite passes the check, and tenant A cannot read tenant B;
 * - the text key goes through apply, `okm check`, and `okm pull` without a
 *   policy change, and pull declares the tenancy again.
 */

import { expect } from "bun:test";

import { DRIVERS, driverRuns, type DriverName } from "../packages/harness/src/client-matrix.js";
import {
  driverTest,
  loadPostgresGate,
  postgresTest,
} from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, withPostgresSchema } from "../packages/harness/src/postgres.js";
import { tenantPolicyExpression } from "../src/contracts/catalog/policy.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import type { TenantKeyType } from "../src/runtime/tenancy/key-type.js";
import { closedLoop } from "./closed-loop.js";
import { openRlsClient } from "./rls-matrix.js";

const gate = await loadPostgresGate();

/** The two tenants of each key type, as the application passes them to `for()`. */
const KEYS = {
  uuid: ["01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21", "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c22"],
  text: ["acme", "globex"],
  integer: [7, 8],
  bigint: ["5000000001", "5000000002"],
} as const;

const TYPES: readonly TenantKeyType[] = ["uuid", "text", "integer", "bigint"];

const notes = table("notes", { id: t.identity(), title: t.text() });

function appFor(type: TenantKeyType) {
  return schema({
    casing: "snake",
    tenancy: rlsTenancy({ key: "tenantId", type }),
    tables: [notes],
  });
}

type Rows = {
  insert(row: unknown): Promise<unknown>;
  find(args?: unknown): Promise<readonly { title: string }[]>;
};

for (const type of TYPES) {
  postgresTest(
    gate,
    `rlsTenancy ${type} key: the stored policy text is the text the runtime prints`,
    () =>
      withPostgresSchema(async (sql, name) => {
        const app = appFor(type);
        for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
        const column = await sql.unsafe<{ type: string }[]>(
          `select format_type(atttypid, atttypmod) as type from pg_attribute
           where attrelid = 'notes'::regclass and attname = 'tenant_id'`,
        );
        const printed = tenantPolicyExpression("tenant_id", column[0]!.type);
        const stored = await sql.unsafe<{ using: string; check: string }[]>(
          `select pg_get_expr(polqual, polrelid) as using, pg_get_expr(polwithcheck, polrelid) as check
           from pg_policy where polrelid = 'notes'::regclass and polname = 'notes_tenant'`,
        );
        expect(stored).toHaveLength(1);
        expect(stored[0]!.using).toBe(printed);
        expect(stored[0]!.check).toBe(printed);
      }),
    20_000,
  );
}

for (const driver of DRIVERS) {
  const run = driverTest(gate, driver, driverRuns(driver));
  for (const type of TYPES) {
    run(
      `${driver}: rlsTenancy ${type} key passes the first-use check and keeps tenants apart`,
      async () => {
        const opened = await openRlsClient(driver as DriverName, appFor(type));
        try {
          const [keyA, keyB] = KEYS[type];
          const own = opened.db.for({ tenantId: keyA }).notes as Rows;
          const other = opened.db.for({ tenantId: keyB }).notes as Rows;
          // The first statement of the client runs the role and policy check.
          await own.insert({ title: "mine" });
          await other.insert({ title: "theirs" });
          expect((await own.find({ limit: 10 })).map((row) => row.title)).toEqual(["mine"]);
          expect((await other.find({ limit: 10 })).map((row) => row.title)).toEqual(["theirs"]);
          const stored = await opened.admin("select count(*)::text as n from notes");
          expect(stored[0]![0]).toBe("2");
        } finally {
          await opened.close();
        }
      },
      60_000,
    );
  }
}

/** The module `okm` runs: one tenant table and one global table, with a text key. */
const TEXT_PROGRAM = `import { schema, table, t } from "okmodel/pg";
import { global, rlsTenancy } from "okmodel/tenancy";

const notes = table("notes", { id: t.identity(), title: t.text() });
const countries = table("countries", { id: t.identity(), name: t.text() }, { tenancy: global("shared") });

export default schema({ tables: [notes, countries], tenancy: rlsTenancy({ key: "tenantId", type: "text" }) });
`;

postgresTest(
  gate,
  "rlsTenancy text key: apply, check, and pull plan no policy change and pull declares the tenancy",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(TEXT_PROGRAM, database.url);
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      const files = Object.values(outcome.pulled).join("\n");
      expect(files).toContain('rlsTenancy({ key: "tenantId", type: "text" })');
      expect(files).not.toMatch(/\btenantId:/);
    } finally {
      await database.close();
    }
  },
  240_000,
);
