/**
 * Disposing a derived client never closes its parent's pool (F15).
 *
 * `with` and `for` clients share the root's pool. `await using` and `close()`
 * on one of them must leave the root usable. The root still closes its own
 * pool.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { watch } from "../src/runtime/pg/watch.js";

const gate = await loadPostgresGate();
const WORKSPACE = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const notes = table("notes", { id: t.identity(), title: t.text() }, { watch: watch() });
const session = sessionSettings({ userId: { name: "app.user_id", type: "text" } });

/** The shapes under test: how a client is derived and which schema it needs. */
const shapes = {
  with: {
    schema: schema({ casing: "snake", tables: [notes] }),
    derive: (db: Root): Derived => db.with({ userId: "u" }),
    ddl: "create table notes (id bigint generated always as identity primary key, title text not null)",
  },
  for: {
    schema: schema({
      casing: "snake",
      tenancy: columnTenancy({ key: "workspaceId", type: "uuid" }),
      tables: [notes],
    }),
    derive: (db: Root): Derived => db.for({ workspaceId: WORKSPACE }),
    ddl: "create table notes (id bigint generated always as identity primary key, workspace_id uuid not null, title text not null)",
  },
} as const;

const drivers = { postgresjs: connectPostgres, pg: connectPg, bun: connectBun } as const;

type Derived = {
  readonly notes: {
    find(options: { limit: number }): Promise<readonly unknown[]>;
    watch(
      options: { maxLag: string; onError: () => void },
      handler: () => void,
    ): { stop(): Promise<void> };
  };
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
};
type Root = Derived & {
  tx(run: (tx: { close(): Promise<void> }) => Promise<void>): Promise<void>;
  connected: Promise<unknown>;
  with(values: { userId: string }): Derived;
  for(scope: { workspaceId: string }): Derived;
};

for (const [driver, connect] of Object.entries(drivers)) {
  for (const [shape, { schema: app, derive, ddl }] of Object.entries(shapes)) {
    for (const max of [1, 3]) {
      postgresTest(
        gate,
        `${driver} max ${String(max)}: disposing a ${shape} client leaves the parent pool open`,
        async () => {
          await withPostgresSchema(async (sql, searchPath) => {
            await sql.unsafe(ddl);
            const db = (connect as unknown as (url: string, options: object) => Root)(
              primaryUrl(),
              { schema: app, max, session, searchPath },
            );
            const fresh = (): Derived => derive(db);
            try {
              await db.connected;

              // From outside: the block ends and the parent still answers.
              {
                await using derived = fresh();
                await derived.notes.find({ limit: 1 });
              }
              await fresh().notes.find({ limit: 1 });

              // From inside a callback that throws.
              const thrown = await (async () => {
                await using derived = fresh();
                await derived.notes.find({ limit: 1 });
                throw new Error("boom");
              })().catch((error: unknown) => error);
              expect(thrown).toBeInstanceOf(Error);
              expect((thrown as Error).message).toBe("boom");
              await fresh().notes.find({ limit: 1 });

              // Double dispose, and close after dispose.
              const twice = fresh();
              await twice[Symbol.asyncDispose]();
              await twice[Symbol.asyncDispose]();
              await twice.close();
              await fresh().notes.find({ limit: 1 });

              // Inside a transaction callback.
              await db.tx(async (tx) => {
                await tx.close();
              });
              await fresh().notes.find({ limit: 1 });

              // With a query in flight.
              const busy = fresh();
              const pending = busy.notes.find({ limit: 1 });
              await busy[Symbol.asyncDispose]();
              await pending;
              await fresh().notes.find({ limit: 1 });

              // From onError: a watch handler fails and its onError disposes the client.
              const watched = fresh();
              let disposed: Promise<void> | undefined;
              let watch: { stop(): Promise<void> } | undefined;
              await new Promise<void>((resolve) => {
                watch = watched.notes.watch(
                  {
                    maxLag: "10m",
                    onError: () => {
                      disposed = watched[Symbol.asyncDispose]();
                      resolve();
                    },
                  },
                  () => {
                    throw new Error("handler");
                  },
                );
              });
              await disposed;
              await watch?.stop();
              await fresh().notes.find({ limit: 1 });
            } finally {
              await db.close();
            }
            // The root closes its own pool.
            const closed = await fresh()
              .notes.find({ limit: 1 })
              .then(
                () => undefined,
                (error: unknown) => error,
              );
            expect(closed).toBeInstanceOf(OkmError);
          });
        },
        60_000,
      );
    }
  }
}
