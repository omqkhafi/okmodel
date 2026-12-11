/**
 * rlsTenancy on a partitioned table.
 *
 * Each case is the evolution closed loop from `closed-loop.ts` on a table
 * with rows: v1 applied, v2 adds a column, then `generate`, `migrate apply`,
 * `check`, `migrate verify`, `pull`, and `check` on the pulled project. The
 * runtime case queries as the application role that RLS applies to.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import {
  createIsolatedDatabase,
  giveDatabaseToOwner,
  openPostgres,
} from "../packages/harness/src/postgres.js";
import { assertBackfillVisible } from "../src/tooling/migrate/data-probe.js";
import { roleStatus } from "../src/tooling/migrate/roles-cmd.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { closedLoop, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";

type Shape = {
  readonly columns: string;
  /** The `table()` options after `primaryKey`. */
  readonly partition: string;
  readonly primaryKey: string;
  /** Rows for `notes`, as `(values)` tuples for `id, "tenantId", body, <key>`. */
  readonly rows: readonly string[];
  /** Extra column list for the insert, after `body`. */
  readonly key: string;
};

const HASH: Shape = {
  columns: `id: t.integer(), body: t.text()`,
  partition: `partition({ by: "hash", key: "tenantId", modulus: 4 })`,
  primaryKey: `["id", "tenantId"]`,
  key: ``,
  rows: [`(1, '${TENANT}', 'a')`, `(2, '${TENANT}', 'b')`],
};

const LIST: Shape = {
  columns: `id: t.integer(), body: t.text(), region: t.text()`,
  partition: `partition({ by: "list", key: "region" }), partitions: { eu: { in: ["eu", "uk"] }, rest: { default: true } }`,
  primaryKey: `["id", "region"]`,
  key: `, region`,
  rows: [`(1, '${TENANT}', 'a', 'eu')`, `(2, '${TENANT}', 'b', 'us')`],
};

const RANGE: Shape = {
  columns: `id: t.integer(), body: t.text(), occurredAt: t.timestamptz()`,
  partition: `partition({ by: "range", key: "occurredAt", width: "month", timeZone: "UTC", origin: "2026-01-01", ahead: 2 })`,
  primaryKey: `["id", "occurredAt"]`,
  key: `, "occurredAt"`,
  rows: [
    `(1, '${TENANT}', 'a', '2026-02-10T00:00:00Z')`,
    `(2, '${TENANT}', 'b', '2026-03-10T00:00:00Z')`,
  ],
};

/** The schema module for one shape. `table` is the table's options source. */
function source(shape: Shape, withNote: boolean | "required", tableOptions = ""): string {
  return `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";
import { rlsTenancy } from "okmodel/tenancy";

const notes = table(
  "notes",
  { ${shape.columns}${withNote === "required" ? ", note: t.id()" : withNote ? ", note: t.text().nullable()" : ""} },
  { primaryKey: ${shape.primaryKey}, partition: ${shape.partition}${tableOptions} },
);

export default schema({ tables: [notes], tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }) });
`;
}

function inserts(shape: Shape, namespace: string): readonly string[] {
  return [
    `insert into ${namespace}notes (id, "tenantId", body${shape.key}) values ${shape.rows.join(", ")}`,
  ];
}

async function loop(
  shape: Shape,
  namespace: string | undefined,
  next: boolean | "required" = true,
  tableOptions = "",
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    const outcome = await closedLoop(source(shape, false, tableOptions), database.url, {
      ...(namespace === undefined
        ? {}
        : { config: `namespace: "${namespace}"`, pullArgs: ["--namespace", namespace] }),
      evolve: {
        next: source(shape, next, tableOptions),
        seed: inserts(shape, namespace === undefined ? "" : `${namespace}.`),
      },
    });
    if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    expect(outcome.kind).toBe("passed");
  } finally {
    await database.close();
  }
}

postgresTest(
  gate,
  "a hash partitioned rlsTenancy table with rows in public closes the evolution loop",
  () => loop(HASH, undefined),
  240_000,
);

postgresTest(
  gate,
  "a list partitioned rlsTenancy table with rows in public closes the evolution loop",
  () => loop(LIST, undefined),
  240_000,
);

postgresTest(
  gate,
  "a range partitioned rlsTenancy table with rows in public closes the evolution loop",
  () => loop(RANGE, undefined),
  240_000,
);

postgresTest(
  gate,
  "a hash partitioned rlsTenancy table with rows in a namespace closes the evolution loop",
  () => loop(HASH, "qa_ns"),
  240_000,
);

postgresTest(
  gate,
  "a list partitioned rlsTenancy table with rows in a namespace closes the evolution loop",
  () => loop(LIST, "qa_ns"),
  240_000,
);

postgresTest(
  gate,
  "a range partitioned rlsTenancy table with rows in a namespace closes the evolution loop",
  () => loop(RANGE, "qa_ns"),
  240_000,
);

postgresTest(
  gate,
  "a comment on a partitioned rlsTenancy table survives the evolution loop",
  () => loop(HASH, undefined, true, `, comment: "Notes the app stores."`),
  240_000,
);

postgresTest(
  gate,
  "a required column with a volatile default on a partitioned rlsTenancy table fills every row",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(source(HASH, false), database.url, {
        evolve: { next: source(HASH, "required"), seed: inserts(HASH, "") },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      const sql = openPostgres(database.url);
      try {
        const [row] = await sql.unsafe<{ total: string; empty: string }[]>(
          `select count(*)::text as total, count(*) filter (where note is null)::text as empty from notes`,
        );
        expect(row).toEqual({ total: "2", empty: "0" });
      } finally {
        await sql.end({ timeout: 5 });
      }
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a query as the application role on a partitioned rlsTenancy table returns only that tenant's rows",
  async () => {
    const database = await createIsolatedDatabase();
    const other = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";
    try {
      await withLoopProject(database.url, source(HASH, false), async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("migrate", "apply")).status).toBe(0);
        await seedRows(database.url, [
          `insert into notes (id, "tenantId", body) values (1, '${TENANT}', 'mine'), (2, '${other}', 'theirs')`,
          `create role qa_rls_app login password 'qa' nosuperuser nobypassrls`,
          `grant usage on schema public to qa_rls_app`,
          `grant select, insert on notes to qa_rls_app`,
          `grant select on okm_meta to qa_rls_app`,
        ]);
        try {
          const built = (await import(`${project.dir}/schema.ts`)) as { default: never };
          const url = new URL(database.url);
          url.username = "qa_rls_app";
          url.password = "qa";
          const db = connect(url.toString(), { schema: built.default, max: 1 }) as unknown as {
            for(input: { tenantId: string }): {
              notes: {
                find(options: { limit: number }): Promise<readonly { body: string }[]>;
                insert(row: { id: number; body: string }): Promise<unknown>;
              };
            };
            close(): Promise<void>;
          };
          try {
            const mine = await db.for({ tenantId: TENANT }).notes.find({ limit: 10 });
            expect(mine.map((row) => row.body)).toEqual(["mine"]);
            await db.for({ tenantId: TENANT }).notes.insert({ id: 3, body: "added" });
            const again = await db.for({ tenantId: TENANT }).notes.find({ limit: 10 });
            expect(again.map((row) => row.body).sort()).toEqual(["added", "mine"]);
            const theirs = await db.for({ tenantId: other }).notes.find({ limit: 10 });
            expect(theirs.map((row) => row.body)).toEqual(["theirs"]);
          } finally {
            await db.close();
          }
          const admin = openPostgres(database.url);
          try {
            const children = await admin.unsafe<{ rls: boolean; forced: boolean }[]>(
              `select c.relrowsecurity as rls, c.relforcerowsecurity as forced
               from pg_inherits i join pg_class c on c.oid = i.inhrelid
               where i.inhparent = 'notes'::regclass`,
            );
            expect(children.length).toBe(4);
            // Children carry no row-level security: a grant on a child exposes every tenant.
            expect(children.every((child) => !child.rls && !child.forced)).toBe(true);
          } finally {
            await admin.end({ timeout: 5 });
          }
        } finally {
          await seedRows(database.url, [`drop owned by qa_rls_app`, `drop role qa_rls_app`]);
        }
      });
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a table comment and a column comment on a partitioned table without tenancy survive the evolution loop",
  async () => {
    const database = await createIsolatedDatabase();
    const text = (withNote: boolean): string => `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const notes = table(
  "notes",
  { id: t.integer(), tenantId: t.integer(), body: t.text().comment("The note text."), ${withNote ? "note: t.text().nullable().comment('Extra.')," : ""} },
  {
    primaryKey: ["id", "tenantId"],
    partition: partition({ by: "hash", key: "tenantId", modulus: 4 }),
    comment: "Notes the app stores.",
  },
);

export default schema({ tables: [notes] });
`;
    try {
      const outcome = await closedLoop(text(false), database.url, {
        evolve: {
          next: text(true),
          seed: [`insert into notes (id, "tenantId", body) values (1, 1, 'a')`],
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      const sql = openPostgres(database.url);
      try {
        const rows = await sql.unsafe<{ comment: string | null }[]>(
          `select obj_description('notes'::regclass) as comment`,
        );
        expect(rows[0]?.comment).toBe("Notes the app stores.");
      } finally {
        await sql.end({ timeout: 5 });
      }
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a backfill from the owner of a partitioned table with forced row security is refused with OKM1926",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const url = await giveDatabaseToOwner(database.url);
      const owner = openPostgres(url);
      try {
        await owner.unsafe(
          `create table notes (id int, "tenantId" int, primary key (id, "tenantId")) partition by hash ("tenantId")`,
        );
        await owner.unsafe(
          `create table notes_h0 partition of notes for values with (modulus 1, remainder 0)`,
        );
        await owner.unsafe(`alter table notes enable row level security`);
        await owner.unsafe(`alter table notes force row level security`);
        let caught: unknown;
        try {
          await assertBackfillVisible(
            (text) =>
              owner
                .unsafe(text)
                .values()
                .then((rows) => ({ rows })),
            "public",
            "notes",
          );
        } catch (error) {
          caught = error;
        }
        expect(caught).toMatchObject({ code: "OKM1926" });
      } finally {
        await owner.end({ timeout: 5 });
      }
    } finally {
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a managed role that owns only a partitioned table fails roleStatus with owns a table",
  async () => {
    const database = await createIsolatedDatabase();
    const name = `qa_part_owner_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
    const admin = openPostgres(database.url);
    try {
      await admin.unsafe(`create role ${name} nologin`);
      await admin.unsafe(
        `create table parted (id int, k int, primary key (id, k)) partition by hash (k)`,
      );
      await admin.unsafe(`alter table parted owner to ${name}`);
      const status = await roleStatus(
        { roles: { migration: { name: `${name}_m` }, app: { name } } } as unknown as Parameters<
          typeof roleStatus
        >[0],
        database.url,
      );
      const row = status.rows.find((entry) => entry.name === name);
      expect(row?.strict).toContain("owns a table");
      expect(status.failed).toBe(true);
    } finally {
      await admin.unsafe(`drop table parted`);
      await admin.unsafe(`drop role ${name}`);
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "okm push of a partitioned rlsTenancy table applies once and the second push finds no changes",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, source(HASH, false), async (project) => {
        const first = await project.run("push");
        expect(first.status).toBe(0);
        const second = await project.run("push");
        expect(second.status).toBe(0);
        expect(second.out).toContain("no changes");
        expect((await project.run("check")).status).toBe(0);
      });
    } finally {
      await database.close();
    }
  },
  120_000,
);
