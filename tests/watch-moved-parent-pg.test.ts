/**
 * The `via()` children of a parent that changed tenant
 * (decision:via-children-follow-a-moved-parent).
 *
 * Every test runs against a real database, with the triggers a migration installs.
 */

import { expect } from "bun:test";
import postgres from "postgres";

import { catalog } from "../src/contracts/catalog/build.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { one, schema, table, t } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { From, watch } from "../src/runtime/pg/watch.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { via } from "../src/runtime/tenancy/via.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

const gate = await loadPostgresGate();

type Sql = ReturnType<typeof openPostgres>;
type Key = Record<string, unknown>;
type Handle = { run(): Promise<void>; stop(): Promise<void> };
type Api = { watch(...args: unknown[]): Handle };
type Db = Record<string, Api> & {
  for(scope: object): Db;
  unscoped(reason: string): Db;
  close(): Promise<void>;
};

const feed = () => watch({ feed: { keep: "1d" } });

/** organizations, projects under them, tasks under projects, steps under tasks. */
function app(
  options: {
    readonly projects?: ReturnType<typeof watch> | undefined;
    readonly steps?: ReturnType<typeof watch>;
  } = {},
) {
  const id = () => t.integer().primaryKey();
  // `{ projects: undefined }` leaves the middle table unfed.
  const projectsWatch = "projects" in options ? options.projects : feed();
  const organizations = table("organizations", { id: id() });
  const projects = table(
    "projects",
    { id: id(), organizationId: t.integer().references("organizations") },
    {
      tenancy: via("organization"),
      relations: { organization: one("organizations", "organizationId") },
      ...(projectsWatch === undefined ? {} : { watch: projectsWatch }),
    },
  );
  const tasks = table(
    "tasks",
    { id: id(), projectId: t.integer().references("projects") },
    {
      tenancy: via("project.organization"),
      relations: { project: one("projects", "projectId") },
      watch: feed(),
    },
  );
  const steps = table(
    "steps",
    { id: id(), taskId: t.integer().references("tasks") },
    {
      tenancy: via("task.project.organization"),
      relations: { task: one("tasks", "taskId") },
      ...(options.steps === undefined ? {} : { watch: options.steps }),
    },
  );
  return schema({
    casing: "snake",
    tenancy: columnTenancy({ key: "tenantId", type: "text" }),
    tables: [organizations, projects, tasks, steps],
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

/** acme has organizations 1 and 3, beta has 2. Projects 10 and 11 are acme's, under organization 1. */
async function seed(sql: Sql): Promise<void> {
  await sql.unsafe(
    `insert into organizations (id, tenant_id) values (1, 'acme'), (2, 'beta'), (3, 'acme')`,
  );
  await sql.unsafe(`insert into projects (id, organization_id) values (10, 1), (11, 1)`);
  await sql.unsafe(`insert into tasks (id, project_id) values (100, 10), (110, 11)`);
  await sql.unsafe(`insert into steps (id, task_id) values (1000, 100), (1100, 110)`);
}

/** The change rows written by `statement`, per `rel`, in `seq` order. */
async function written(sql: Sql, statement: string): Promise<string[]> {
  const head = await sql.unsafe(`select coalesce(max(seq), 0)::text as seq from okm_changes`);
  await sql.unsafe(statement);
  const rows = await sql.unsafe(
    `select rel, op, key ->> 'id' as id, tenant from okm_changes
     where seq > $1::bigint and rel <> 'organizations' order by rel, (key ->> 'id')::int, seq`,
    [String(head[0]?.seq)],
  );
  return rows.map((r) => `${String(r.rel)} ${String(r.op)} ${String(r.id)} ${String(r.tenant)}`);
}

const moved = (rel: string, id: number, from = "acme", to = "beta"): string[] => [
  `${rel} delete ${String(id)} ${from}`,
  `${rel} update ${String(id)} ${to}`,
];

async function settle(subs: readonly Handle[], done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    for (const sub of subs) await sub.run();
    if (done()) return;
    await Bun.sleep(25);
  }
  throw new Error("timed out waiting for the feed");
}

postgresTest(
  gate,
  "moving an organization deletes under the old tenant and upserts under the new",
  async () => {
    await withDb(app({ steps: feed() }), async (db, sql) => {
      await seed(sql);
      const log: Record<string, string[]> = { acme: [], beta: [] };
      const subs = ["acme", "beta"].flatMap((tenant) =>
        ["projects", "tasks", "steps"].map((name) =>
          db.for({ tenantId: tenant })[name]!.watch(
            `${tenant}-idx`,
            { from: From.now },
            {
              upsert: (row: Key) => void log[tenant]!.push(`upsert ${name} ${String(row.id)}`),
              delete: (key: Key) => void log[tenant]!.push(`delete ${name} ${String(key.id)}`),
            },
          ),
        ),
      );
      for (const sub of subs) await sub.run();
      expect(
        await written(sql, `update organizations set tenant_id = 'beta' where id = 1`),
      ).toEqual([
        ...moved("projects", 10),
        ...moved("projects", 11),
        ...moved("steps", 1000),
        ...moved("steps", 1100),
        ...moved("tasks", 100),
        ...moved("tasks", 110),
      ]);
      await settle(subs, () => log.acme!.length >= 6 && log.beta!.length >= 6);
      const all = [
        "projects 10",
        "projects 11",
        "steps 1000",
        "steps 1100",
        "tasks 100",
        "tasks 110",
      ];
      expect(log.acme!.sort()).toEqual(all.map((row) => `delete ${row}`));
      expect(log.beta!.sort()).toEqual(all.map((row) => `upsert ${row}`));
      for (const sub of subs) await sub.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "re-parenting a project or a task moves its own children only",
  async () => {
    // The middle table is not fed: its children still follow.
    for (const projects of [feed(), undefined]) {
      await withDb(app({ projects, steps: feed() }), async (_db, sql) => {
        await seed(sql);
        const own = projects === undefined ? [] : moved("projects", 10);
        expect(await written(sql, `update projects set organization_id = 2 where id = 10`)).toEqual(
          [...own, ...moved("steps", 1000), ...moved("tasks", 100)],
        );
        // Within one tenant nothing below moves.
        expect(await written(sql, `update projects set organization_id = 3 where id = 11`)).toEqual(
          projects === undefined ? [] : ["projects update 11 acme"],
        );
        expect(await written(sql, `update organizations set id = id`)).toEqual([]);
        expect(await written(sql, `update tasks set project_id = 10 where id = 110`)).toEqual([
          ...moved("steps", 1100),
          ...moved("tasks", 110),
        ]);
      });
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a move wakes the children's watchers of both tenants",
  async () => {
    await withDb(app(), async (db, sql) => {
      await seed(sql);
      const wakes = { acme: 0, beta: 0 };
      const subs: Handle[] = [];
      for (const tenant of ["acme", "beta"] as const) {
        const sub = db.for({ tenantId: tenant }).tasks!.watch({ maxLag: "10m" }, () => {
          wakes[tenant] += 1;
        });
        await sub.run();
        subs.push(sub);
      }
      await sql.unsafe(`update organizations set tenant_id = 'beta' where id = 1`);
      for (let wait = 0; wait < 200 && (wakes.acme < 2 || wakes.beta < 2); wait += 1) {
        await Bun.sleep(10);
      }
      expect(wakes).toEqual({ acme: 2, beta: 2 });
      for (const sub of subs) await sub.stop();
    });
  },
  30_000,
);

postgresTest(
  gate,
  "a 10k-children move joins once: no subquery per row",
  async () => {
    await withDb(app(), async (_db, sql, url) => {
      await sql.unsafe(`insert into organizations (id, tenant_id) values (1, 'acme'), (2, 'acme')`);
      await sql.unsafe(`insert into projects (id, organization_id) values (10, 1), (20, 2)`);
      await sql.unsafe(
        `insert into tasks (id, project_id) select g, case when g = 1 then 20 else 10 end from generate_series(1, 10001) g`,
      );
      await sql.unsafe(`analyze`);
      const plans: string[] = [];
      const explained = postgres(url, {
        max: 1,
        onnotice: (notice) => void plans.push(String(notice.message)),
      });
      try {
        await explained.unsafe(`load 'auto_explain'`);
        // A one-row move first: the plan this session caches is the one the large move runs.
        for (let at = 0; at < 6; at += 1) {
          const tenant = at % 2 === 0 ? "beta" : "acme";
          await explained.unsafe(`update organizations set tenant_id = '${tenant}' where id = 2`);
        }
        await explained.unsafe(
          `set auto_explain.log_min_duration = 0;
           set auto_explain.log_nested_statements = on; set auto_explain.log_analyze = on;
           set auto_explain.log_level = 'notice'`,
        );
        await explained.unsafe(`update organizations set tenant_id = 'beta' where id = 1`);
      } finally {
        await explained.end({ timeout: 5 });
      }
      const child = plans.find((plan) => plan.includes("'tasks'") && plan.includes("moved"));
      expect(child).toBeDefined();
      expect(child).not.toContain("SubPlan");
      // A constant number of loops (one per op at most), never one per child row.
      const scans = child!
        .split("\n")
        .filter((line) => / on (tasks|projects|okm_old|okm_new)\b/.test(line));
      expect(scans.length).toBeGreaterThan(0);
      for (const line of scans) expect(line).toMatch(/loops=[12]\)/);
      const tagged = await sql.unsafe(
        `select count(*)::int as n from okm_changes where rel = 'tasks' and op = 'delete' and tenant = 'acme' and (key ->> 'id')::int > 1`,
      );
      expect(tagged[0]?.n).toBe(10_000);
    });
  },
  120_000,
);
