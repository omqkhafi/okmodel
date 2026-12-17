/**
 * Lazily built table handles against PostgreSQL, on each server driver
 * (decision:a-client-builds-a-table-handle-on-first-read).
 *
 * `for()` and `with()` wrap the pool when the client is opened, not when its
 * first handle is built, so a transaction that reads no table before its first
 * batch still runs as the tenant and with the settings.
 */

import { expect } from "bun:test";

import type { SchemaHook } from "../src/dialects/pg/model.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const gate = await loadPostgresGate();
const WORKSPACE = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const OTHER = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";

const columns = () => ({ id: t.text().primaryKey(), actor: t.text().nullable() });
const app = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "workspaceId", type: "uuid" }),
  tables: [table("notes", columns()), table("tags", columns()), table("files", columns())],
});
const settings = sessionSettings({ userId: { name: "app.user_id", type: "text" } });

const ddl = ["notes", "tags", "files"].map(
  (name) => `create table ${name} (
     id text primary key,
     workspace_id uuid not null,
     actor text default nullif(current_setting('app.user_id', true), '')
   )`,
);

type Row = { readonly id: string; readonly actor: string | null };
type Handle = {
  find(options: object): Promise<readonly Row[]>;
  insert(row: object): Promise<Row>;
};
type Client = {
  readonly notes: Handle;
  readonly tags: Handle;
  readonly files: Handle;
  readonly connected: Promise<unknown>;
  table(name: string): Handle;
  batch(ops: readonly unknown[]): Promise<unknown>;
  tx<T>(run: (tx: Client) => Promise<T>): Promise<T>;
  with(values: { userId: string }): Client;
  for(scope: { workspaceId: string }): Client;
  close(): Promise<void>;
};

let builds: string[] = [];
const hook: SchemaHook = (target, ctx) => {
  if (ctx.table !== undefined) builds.push(ctx.table);
  settings.hook(target, ctx);
};

const all = { orderBy: { id: "asc" }, limit: 10, select: ["id", "actor"] };
const drivers = { postgresjs: connectPostgres, pg: connectPg, bun: connectBun } as const;

for (const [driver, connect] of Object.entries(drivers)) {
  postgresTest(
    gate,
    `${driver}: derived clients build only the handles their statements name`,
    async () => {
      await withPostgresSchema(async (sql, searchPath) => {
        for (const statement of ddl) await sql.unsafe(statement);
        builds = [];
        const root = (connect as unknown as (url: string, options: object) => Client)(
          primaryUrl(),
          { schema: app, max: 2, session: { hook }, searchPath },
        );
        try {
          await root.connected;
          expect(builds).toEqual([]);

          const scoped = root.with({ userId: "ann" }).for({ workspaceId: WORKSPACE });
          expect(builds).toEqual([]);

          // A batch across two tables builds those two.
          await scoped.batch([
            scoped.notes.insert({ id: "n1" }),
            scoped.table("tags").insert({ id: "t1" }),
          ]);
          expect(builds).toEqual(["notes", "tags"]);
          expect(await scoped.notes.find(all)).toEqual([{ id: "n1", actor: "ann" }]);
          expect(await scoped.tags.find(all)).toEqual([{ id: "t1", actor: "ann" }]);
          expect(builds).toEqual(["notes", "tags"]);

          // A transaction and a nested one build their own, on first read.
          builds = [];
          await scoped.tx(async (tx) => {
            expect(builds).toEqual([]);
            expect((await tx.notes.insert({ id: "n2" })).actor).toBe("ann");
            expect(builds).toEqual(["notes"]);
            builds = [];
            await tx.tx(async (inner) => {
              expect(builds).toEqual([]);
              const { files } = inner;
              expect(files).toBe(inner.table("files"));
              expect((await files.insert({ id: "f1" })).actor).toBe("ann");
              expect(builds).toEqual(["files"]);
            });
          });

          // Another tenant's client sees none of it, through handles of its own.
          const other = root.for({ workspaceId: OTHER });
          expect(await other.notes.find(all)).toEqual([]);
          expect(await scoped.notes.find(all)).toEqual([
            { id: "n1", actor: "ann" },
            { id: "n2", actor: "ann" },
          ]);
          expect(await scoped.files.find(all)).toEqual([{ id: "f1", actor: "ann" }]);
        } finally {
          await root.close();
        }
      });
    },
    60_000,
  );
}
