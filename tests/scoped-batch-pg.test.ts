/**
 * A scoped write inside a root `db.batch` is refused before anything is sent (F18).
 *
 * The root batch runs on the root's pool, which carries no tenant setting. A
 * scoped write inside it would reach the database without its scope and die on
 * a row-level security policy the driver reports unmapped. `scope.batch([...])`
 * runs the same writes with their scope.
 */

import { uuidv4 } from "../src/runtime/ids/index.js";
import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { id, schema, table, text } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { columnTenancy, rlsTenancy } from "../src/runtime/tenancy/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const gate = await loadPostgresGate();
const ACME = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const BETA = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";
const PASSWORD = "scopedbatchsecret";

const tags = table("tags", { id: id({ default: uuidv4 }), name: text() });
const app = schema({
  casing: "snake",
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
  tables: [tags],
});

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

postgresTest(
  gate,
  "a scoped write in a root batch is OKM2131 before anything is sent, and scope.batch works",
  async () => {
    await withPostgresSchema(async (admin, schemaName) => {
      for (const statement of renderCatalog(app.catalog, schemaName)) {
        await admin.unsafe(statement);
      }
      const role = `r_${schemaName}`;
      await admin.unsafe(
        `create role ${role} login password '${PASSWORD}' nosuperuser nobypassrls`,
      );
      try {
        await admin.unsafe(`grant connect on database okm to ${role}`);
        await admin.unsafe(`grant usage on schema ${schemaName} to ${role}`);
        await admin.unsafe(
          `grant select, insert, update, delete on all tables in schema ${schemaName} to ${role}`,
        );
        const url = new URL(primaryUrl());
        url.username = role;
        url.password = PASSWORD;
        const db = connect(url.toString(), { schema: app, max: 2, searchPath: schemaName });
        try {
          await db.connected;
          const acme = db.for({ tenantId: ACME });
          const beta = db.for({ tenantId: BETA });

          const refused = await caught(() => db.batch([acme.tags.insert({ name: "x" })]));
          expect(refused).toBeInstanceOf(OkmError);
          const error = refused as OkmError;
          expect(error.code).toBe("OKM2131");
          expect(error.kind).toBe("invalid");
          expect(error.fix.summary).toContain("scope.batch([...])");
          expect(error.batchIndex).toBe(0);

          // A different scope inside a scoped batch is refused the same way.
          const mixed = await caught(() => acme.batch([beta.tags.insert({ name: "y" })]));
          expect((mixed as OkmError).code).toBe("OKM2131");

          // Nothing was sent: no row exists for either tenant.
          expect(await acme.tags.find({ limit: 5 })).toEqual([]);
          expect(await beta.tags.find({ limit: 5 })).toEqual([]);

          const done = await acme.batch([
            acme.tags.insert({ name: "a" }),
            acme.tags.insert({ name: "b" }),
          ]);
          expect(done.length).toBe(2);
          expect((await acme.tags.find({ limit: 5 })).length).toBe(2);
          expect(await beta.tags.find({ limit: 5 })).toEqual([]);
        } finally {
          await db.close();
        }
      } finally {
        await admin.unsafe(`drop owned by ${role}`).catch(() => undefined);
        await admin.unsafe(`drop role if exists ${role}`).catch(() => undefined);
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a root batch of scoped writes still runs under column tenancy, where the tenant is in the SQL",
  async () => {
    const columned = schema({
      casing: "snake",
      tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
      tables: [tags],
    });
    await withPostgresSchema(async (admin, schemaName) => {
      for (const statement of renderCatalog(columned.catalog, schemaName)) {
        await admin.unsafe(statement);
      }
      const db = connect(primaryUrl(), { schema: columned, max: 2, searchPath: schemaName });
      try {
        await db.connected;
        const acme = db.for({ tenantId: ACME });
        const beta = db.for({ tenantId: BETA });
        await db.batch([acme.tags.insert({ name: "a" }), beta.tags.insert({ name: "b" })]);
        expect((await acme.tags.find({ limit: 5 })).map((row) => row.name)).toEqual(["a"]);
        expect((await beta.tags.find({ limit: 5 })).map((row) => row.name)).toEqual(["b"]);
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);
