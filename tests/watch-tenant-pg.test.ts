/**
 * The tenant on feed changes, `via()` tables and cascades
 * (decision:feed-tenant-is-the-scope-and-via-resolves-top-down).
 *
 * Every test runs against a real database, with the triggers a migration installs.
 */

import { expect } from "bun:test";
import postgres from "postgres";

import { catalog } from "../src/contracts/catalog/build.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { placeCatalog } from "../src/dialects/pg/place-catalog.js";
import { one, schema, table, t } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { columnTenancy, compositeTenancy } from "../src/runtime/tenancy/index.js";
import { via } from "../src/runtime/tenancy/via.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { planPullRoutines } from "../src/tooling/migrate/pull-emit.js";
import { From, watch } from "../src/runtime/pg/watch.js";

const gate = await loadPostgresGate();

type Sql = ReturnType<typeof openPostgres>;
type Key = Record<string, unknown>;
type Change = { op: string; key: Key; tenant?: Key };
type Handle = { run(): Promise<void>; stop(): Promise<void> };
type Api = {
  insert(row: object): Promise<unknown>;
  watch(...args: unknown[]): Handle;
};
type Db = Record<string, Api> & {
  for(scope: object): Db;
  unscoped(reason: string): Db;
  close(): Promise<void>;
};

const feed = () => watch({ notify: false, feed: { keep: "1d" } });
const cascade = { onDelete: "cascade" } as const;

/** organizations, then `via()` projects, then `via()` tasks. The options pick which are fed. */
function app(
  options: {
    readonly projects?: ReturnType<typeof watch>;
    readonly tasks?: ReturnType<typeof watch>;
    readonly type?: "text" | "integer" | "uuid";
    readonly keep?: string;
  } = {},
) {
  const organizations = table("organizations", { id: t.integer().primaryKey() });
  const projects = table(
    "projects",
    {
      id: t.integer().primaryKey(),
      organizationId: t.integer().references("organizations", cascade),
    },
    {
      tenancy: via("organization"),
      relations: { organization: one("organizations", "organizationId") },
      ...(options.projects === undefined ? {} : { watch: options.projects }),
    },
  );
  const tasks = table(
    "tasks",
    {
      id: t.integer().primaryKey(),
      projectId: t.integer().nullable().references("projects", cascade),
    },
    {
      tenancy: via("project.organization"),
      relations: { project: one("projects", "projectId") },
      ...(options.tasks === undefined ? {} : { watch: options.tasks }),
    },
  );
  return schema({
    casing: "snake",
    tenancy: columnTenancy({ key: "tenantId", type: options.type ?? "text" }),
    tables: [organizations, projects, tasks],
  });
}

async function withDb(
  built: { readonly catalog: Catalog },
  run: (db: Db, sql: Sql, url: string) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  const db = connect(database.url, { schema: built as never, max: 8 }) as unknown as Db;
  try {
    const plan = planMigration({
      before: catalog([]),
      after: built.catalog,
      schema: "public",
      name: "create",
    });
    for (const step of plan.steps) await sql.unsafe(step.sql);
    await run(db, sql, database.url);
  } finally {
    await db.close();
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

/** Runs passes until `done`: a transaction open elsewhere in the cluster holds the horizon. */
async function settle(sub: Handle, done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    await sub.run();
    if (done()) return;
    await Bun.sleep(25);
  }
  throw new Error("timed out waiting for the feed");
}

const shown = (change: Change): string =>
  `${change.op}:${String(change.key.id)}:${JSON.stringify(change.tenant)}`;

/** Every change a function-form consumer of `name` reads until `count` of them arrived. */
async function changes(db: Db, name: string, count: number): Promise<string[]> {
  const seen: string[] = [];
  const sub = db
    .unscoped("cdc")
    [name]!.watch(
      "all",
      { from: From.start, maxLag: "30s" },
      (batch: readonly Change[]) => void seen.push(...batch.map(shown)),
    );
  await settle(sub, () => seen.length >= count);
  await sub.run();
  await sub.stop();
  return seen;
}

/** Two tenants, each with one organization (1 acme, 2 beta). */
async function seed(sql: Sql): Promise<void> {
  await sql.unsafe(`insert into organizations (id, tenant_id) values (1, 'acme'), (2, 'beta')`);
}

const acme = `{"tenantId":"acme"}`;
const beta = `{"tenantId":"beta"}`;

postgresTest(
  gate,
  "a scoped consumer of a via() table never gets another tenant's key",
  async () => {
    await withDb(app({ projects: feed() }), async (db, sql) => {
      await seed(sql);
      const log: string[] = [];
      const sub = db.for({ tenantId: "acme" }).projects!.watch(
        "idx",
        { from: From.start, maxLag: "30s" },
        {
          upsert: (row: Key, { tenant }: { tenant?: Key }) =>
            void log.push(`upsert:${String(row.id)}:${JSON.stringify(tenant)}`),
          delete: (key: Key, { tenant }: { tenant?: Key }) =>
            void log.push(`delete:${String(key.id)}:${JSON.stringify(tenant)}`),
        },
      );
      await db.for({ tenantId: "beta" }).projects!.insert({ id: 10, organizationId: 2 });
      await db.for({ tenantId: "acme" }).projects!.insert({ id: 11, organizationId: 1 });
      await settle(sub, () => log.length >= 1);
      expect(log).toEqual([`upsert:11:${acme}`]);
      log.length = 0;
      await sql.unsafe(`delete from projects`);
      await settle(sub, () => log.length >= 1);
      await sub.run();
      expect(log).toEqual([`delete:11:${acme}`]);
      await sub.stop();

      // A row change that carries no tenant is delivered to no scoped consumer.
      await sql.unsafe(
        `insert into okm_changes (xid, rel, op, key) values (pg_current_xact_id(), 'projects', 'delete', '{"id": 99}')`,
      );
      const late: string[] = [];
      const again = db
        .for({ tenantId: "acme" })
        .projects!.watch(
          "late",
          { from: From.start, maxLag: "30s" },
          (batch: readonly Change[]) => void late.push(...batch.map(shown)),
        );
      await settle(again, () => late.length >= 2);
      await again.run();
      expect(late).toEqual([`insert:11:${acme}`, `delete:11:${acme}`]);
      await again.stop();

      const all = await changes(db, "projects", 5);
      expect(all).toEqual([
        `insert:10:${beta}`,
        `insert:11:${acme}`,
        `delete:10:${beta}`,
        `delete:11:${acme}`,
        `delete:99:undefined`,
      ]);
    });
  },
);

postgresTest(gate, "change.tenant on a column table is the scope db.for() takes", async () => {
  const notes = table("notes", { id: t.integer().primaryKey() }, { watch: feed() });
  const built = schema({
    casing: "snake",
    tenancy: columnTenancy({ key: "tenantId", type: "text" }),
    tables: [notes],
  });
  await withDb(built, async (db, sql) => {
    await db.for({ tenantId: "acme" }).notes!.insert({ id: 1 });
    await sql.unsafe("truncate notes");
    await db.for({ tenantId: "beta" }).notes!.insert({ id: 2 });
    const seen: Change[] = [];
    const sub = db
      .unscoped("cdc")
      .notes!.watch(
        "all",
        { from: From.start, maxLag: "30s" },
        (batch: readonly Change[]) => void seen.push(...batch),
      );
    await settle(sub, () => seen.length >= 3);
    await sub.stop();
    expect(seen.map((change) => change.tenant)).toEqual([
      { tenantId: "acme" },
      undefined,
      { tenantId: "beta" },
    ]);
    expect("tenant" in (seen[1] as object)).toBe(false);
    expect(() => db.for(seen[0]!.tenant!)).not.toThrow();
  });
});

postgresTest(
  gate,
  "a cascade tags every child with its own tenant, one and two levels",
  async () => {
    await withDb(app({ tasks: feed() }), async (db, sql) => {
      await seed(sql);
      await sql.unsafe(
        `insert into projects (id, organization_id) values (10, 1), (11, 1), (20, 2)`,
      );
      await sql.unsafe(
        `insert into tasks (id, project_id) values (100, 10), (110, 11), (111, 11), (200, 20)`,
      );
      const head = await sql.unsafe(`select max(seq)::text as seq from okm_changes`);
      // One level: the direct parent goes.
      await sql.unsafe(`delete from projects where id = 10`);
      // Two levels, through the unfed middle table, across both tenants in one statement.
      await sql.unsafe(`delete from organizations`);
      const rows = await sql.unsafe(
        `select rel, op, key ->> 'id' as id, tenant from okm_changes where seq > $1::bigint order by seq`,
        [String(head[0]?.seq)],
      );
      const tasks = rows
        .filter((row) => row.rel === "tasks")
        .map((row) => `${String(row.op)} ${String(row.id)} ${String(row.tenant)}`)
        .sort();
      expect(tasks).toEqual([
        "delete 100 acme",
        "delete 110 acme",
        "delete 111 acme",
        "delete 200 beta",
      ]);
      // The middle and the root wrote markers, under their own names.
      expect([...new Set(rows.map((row) => String(row.rel)))].sort()).toEqual([
        "organizations",
        "projects",
        "tasks",
      ]);
      const all = await changes(db, "tasks", 8);
      expect(all.filter((line) => line.startsWith("delete")).sort()).toEqual([
        `delete:100:${acme}`,
        `delete:110:${acme}`,
        `delete:111:${acme}`,
        `delete:200:${beta}`,
      ]);
      expect(all).toHaveLength(8);
    });
  },
);

postgresTest(gate, "markers are pruned with the via() table's keep", async () => {
  const built = app({ tasks: watch({ notify: false, feed: { keep: 1 } }) });
  await withDb(built, async (db, sql) => {
    await seed(sql);
    await sql.unsafe(`insert into projects (id, organization_id) values (10, 1)`);
    await sql.unsafe(`insert into tasks (id, project_id) values (100, 10)`);
    await sql.unsafe(`delete from organizations`);
    const count = async (): Promise<number> =>
      Number((await sql.unsafe(`select count(*)::int as n from okm_changes`))[0]?.n);
    expect(await count()).toBeGreaterThan(2);
    const sub = db.unscoped("cdc").tasks!.watch("all", { from: From.start }, () => undefined);
    for (let attempt = 0; attempt < 100 && (await count()) > 0; attempt += 1) {
      await sub.run();
      await Bun.sleep(25);
    }
    expect(await count()).toBe(0);
    const floors = await sql.unsafe(`select rel from okm_feed_floor`);
    expect(floors.map((row) => String(row.rel))).toEqual(["tasks"]);
    await sub.stop();
  });
});

postgresTest(gate, "a fed parent writes no marker, and set null removes the old key", async () => {
  await withDb(app({ projects: feed(), tasks: feed() }), async (db, sql) => {
    await seed(sql);
    await sql.unsafe(`insert into projects (id, organization_id) values (10, 1), (20, 2)`);
    await sql.unsafe(`insert into tasks (id, project_id) values (100, 10), (200, 20)`);
    const marks = await sql.unsafe(
      `select tgrelid::regclass::text as t from pg_trigger where tgname = 'okm_via_mark'`,
    );
    expect(marks.map((row) => String(row.t))).toEqual(["organizations"]);
    const log: string[] = [];
    const sub = db.for({ tenantId: "acme" }).tasks!.watch(
      "idx",
      { from: From.start, maxLag: "30s" },
      {
        upsert: (row: Key) => void log.push(`upsert:${String(row.id)}`),
        delete: (key: Key) => void log.push(`delete:${String(key.id)}`),
      },
    );
    await settle(sub, () => log.length >= 1);
    // The row leaves its tenant: moved to beta's project, then back, then to no project at all.
    for (const [statement, expected] of [
      [`update tasks set project_id = 20 where id = 100`, "delete:100"],
      [`update tasks set project_id = 10 where id = 100`, "upsert:100"],
      [`update tasks set project_id = null where id = 100`, "delete:100"],
    ] as const) {
      log.length = 0;
      await sql.unsafe(statement);
      await settle(sub, () => log.length >= 1);
      await sub.run();
      expect(log).toEqual([expected]);
    }
    await sub.stop();
  });
});

postgresTest(gate, "a snapshot carries the tenant of each row", async () => {
  await withDb(app({ tasks: feed() }), async (db, sql) => {
    await seed(sql);
    await sql.unsafe(`insert into projects (id, organization_id) values (10, 1), (20, 2)`);
    await sql.unsafe(`insert into tasks (id, project_id) values (100, 10), (200, 20)`);
    const read = async (client: Db, name: string): Promise<string[]> => {
      const seen: string[] = [];
      const sub = client.tasks!.watch(
        name,
        { from: From.snapshot },
        {
          upsert: (row: Key, { tenant }: { tenant?: Key }) =>
            void seen.push(
              `${String(row.id)}:${JSON.stringify(tenant)}:${Object.keys(row).join()}`,
            ),
        },
      );
      await sub.run();
      await sub.stop();
      return seen.slice(0, name === "all" ? 2 : 1);
    };
    expect(await read(db.unscoped("cdc"), "all")).toEqual([
      `100:${acme}:id,projectId`,
      `200:${beta}:id,projectId`,
    ]);
    expect(await read(db.for({ tenantId: "beta" }), "beta")).toEqual([`200:${beta}:id,projectId`]);
  });
});

postgresTest(
  gate,
  "integer, uuid and composite tenant keys decode with the column codec",
  async () => {
    for (const [type, value] of [
      ["integer", 7],
      ["uuid", "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c02"],
    ] as const) {
      await withDb(app({ projects: feed(), type }), async (db) => {
        await db.for({ tenantId: value }).organizations!.insert({ id: 1 });
        await db.for({ tenantId: value }).projects!.insert({ id: 10, organizationId: 1 });
        const seen: unknown[] = [];
        const sub = db
          .for({ tenantId: value })
          .projects!.watch(
            "all",
            { from: From.start },
            (batch: readonly Change[]) => void seen.push(...batch.map((change) => change.tenant)),
          );
        await settle(sub, () => seen.length >= 1);
        await sub.stop();
        expect(seen).toEqual([{ tenantId: value }]);
      });
    }
    const notes = table("notes", { id: t.integer().primaryKey() }, { watch: feed() });
    const composite = schema({
      casing: "snake",
      tenancy: compositeTenancy({ key: ["orgId", "region"], type: "text" }),
      tables: [notes],
    });
    await withDb(composite, async (db) => {
      const scope = { orgId: "acme", region: "eu" };
      await db.for(scope).notes!.insert({ id: 1 });
      await db.for({ orgId: "acme", region: "us" }).notes!.insert({ id: 2 });
      const seen: unknown[] = [];
      const sub = db
        .for(scope)
        .notes!.watch(
          "all",
          { from: From.start },
          (batch: readonly Change[]) => void seen.push(...batch.map((change) => change.tenant)),
        );
      await settle(sub, () => seen.length >= 1);
      await sub.run();
      await sub.stop();
      expect(seen).toEqual([scope]);
    });
  },
);

postgresTest(gate, "the wake of a via() table names its rows' tenants", async () => {
  for (const projects of [watch(), watch({ feed: { keep: "1d" } })]) {
    await withDb(app({ projects }), async (db, sql, url) => {
      await seed(sql);
      const listener = openPostgres(url);
      const payloads: string[] = [];
      try {
        await listener.listen("okm_w_projects", (payload) => void payloads.push(payload));
        const next = async (statement: string): Promise<string> => {
          const before = payloads.length;
          await sql.unsafe(statement);
          for (let wait = 0; wait < 200 && payloads.length === before; wait += 1) {
            await Bun.sleep(10);
          }
          return payloads[before] ?? "none";
        };
        const insert = `insert into projects (id, organization_id) values`;
        expect(await next(`${insert} (10, 2)`)).toBe(`["beta"]`);
        expect(await next(`${insert} (11, 1)`)).toBe(`["acme"]`);
        expect(await next(`update projects set organization_id = 1 where id = 10`)).toBe(
          `["acme", "beta"]`,
        );
        expect(await next(`delete from projects where id = 11`)).toBe(`["acme"]`);
        // A cascade leaves a push-only table no parent to read, so every listener wakes.
        expect(await next(`delete from organizations where id = 1`)).toBe(
          projects.feed === undefined ? "" : `["acme"]`,
        );
      } finally {
        await listener.end({ timeout: 5 });
      }
      let wakes = 0;
      const sub = db.for({ tenantId: "acme" }).projects!.watch({ maxLag: "30s" }, () => {
        wakes += 1;
      });
      await sub.run();
      const before = wakes;
      await sql.unsafe(`insert into organizations (id, tenant_id) values (3, 'acme')`);
      await sql.unsafe(`insert into projects (id, organization_id) values (20, 2)`);
      await Bun.sleep(300);
      expect(wakes).toBe(before);
      await sql.unsafe(`insert into projects (id, organization_id) values (30, 3)`);
      for (let wait = 0; wait < 200 && wakes === before; wait += 1) await Bun.sleep(10);
      expect(wakes).toBe(before + 1);
      await sub.stop();
    });
  }
});

postgresTest(
  gate,
  "a cascade of 10k rows reads the parent's delete rows once",
  async () => {
    await withDb(app({ tasks: feed() }), async (_db, sql, url) => {
      await seed(sql);
      await sql.unsafe(
        `insert into projects (id, organization_id) select g, 1 from generate_series(1, 10000) g`,
      );
      await sql.unsafe(
        `insert into tasks (id, project_id) select g, g from generate_series(1, 10000) g`,
      );
      const plans: string[] = [];
      const explained = postgres(url, {
        max: 1,
        onnotice: (notice) => void plans.push(String(notice.message)),
      });
      try {
        await explained.unsafe(
          `load 'auto_explain'; set auto_explain.log_min_duration = 0;
           set auto_explain.log_nested_statements = on; set auto_explain.log_analyze = on;
           set auto_explain.log_level = 'notice'`,
        );
        await explained.unsafe(`delete from organizations where id = 1`);
      } finally {
        await explained.end({ timeout: 5 });
      }
      const child = plans.find((plan) => plan.includes("'tasks', 'delete'"));
      expect(child).toBeDefined();
      expect(child).not.toContain("SubPlan");
      const reads = child!.split("\n").filter((line) => /Scan.* on okm_changes/.test(line));
      expect(reads.length).toBeGreaterThan(0);
      for (const line of reads) expect(line).toContain("loops=1)");
      const tagged = await sql.unsafe(
        `select count(*)::int as n from okm_changes where rel = 'tasks' and op = 'delete' and tenant = 'acme'`,
      );
      expect(tagged[0]?.n).toBe(10_000);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "placement moves the parents a via() trigger names, and pull drops markers",
  async () => {
    const built = app({ tasks: feed() });
    const placed = placeCatalog(built.catalog, "oke", new Map());
    const bodies = placed.objects.flatMap((object) =>
      object.kind === "function" ? [object.definition.body] : [],
    );
    expect(bodies.join("\n")).toContain(`left join "oke"."projects"`);
    expect(bodies.join("\n")).not.toContain(`"public".`);
    const pulled = planPullRoutines(built.catalog, new Map());
    expect(Bun.inspect(pulled, { depth: 8 })).not.toContain("okm_via_mark");
  },
);
