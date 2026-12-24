/**
 * The schemas and scenarios `testing-namespace.test.ts` (PGlite) and `testing-namespace-pg.test.ts`
 * (postgres.js, node-postgres, Bun.sql) share: `projects` and `runs` in `public`, `jobs` in `oke`.
 */

import { expect } from "bun:test";

import type { DriverPool } from "../src/contracts/driver.js";
import { fn, trigger, triggerType } from "../src/dialects/pg/fn/index.js";
import { index, schema, sql, t, table } from "../src/dialects/pg/index.js";
import "../src/dialects/pg/policy.js";
import { sequence } from "../src/dialects/pg/seq/index.js";
import { materializedView, view } from "../src/dialects/pg/view/index.js";
import { timestamps } from "../src/runtime/traits/index.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import { testing } from "../src/tooling/testing/index.js";
import { A, B, signedSession, watched } from "./testing-plain-role-fixtures.js";

/** Fresh tables for each schema, so one tenancy never writes into another's. */
function tables() {
  const projects = table("projects", { id: t.id(), name: t.text() });
  const jobs = table(
    "jobs",
    {
      id: t.id(),
      title: t.text(),
      projectId: t.uuid().references("projects"),
      number: sequence().column(),
    },
    { namespace: "oke", indexes: (columns) => [index(columns.title)] },
  );
  /** In `public`, with a foreign key into `oke`. */
  const runs = table("runs", { id: t.id(), jobId: t.uuid().references("jobs") });
  const shouting = trigger("jobs_shout", {
    on: jobs,
    timing: "before",
    events: ["insert"],
    level: "row",
    calls: shout,
  });
  return { projects, jobs, runs, shouting };
}

const shout = fn("shout_title", {
  returns: triggerType,
  language: "plpgsql",
  body: sql`begin new.title = upper(new.title); return new; end`,
  dependsOn: [],
});
const unscoped = tables();
export const plain = schema({
  traits: [timestamps()],
  tables: [unscoped.projects, unscoped.jobs, unscoped.runs],
  functions: [shout],
  triggers: [unscoped.shouting],
});

const own = tables();
/** The same tables under signed `rlsTenancy`, with two views that read the table in `oke`. */
export const signed = schema({
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
  session: signedSession,
  traits: [timestamps()],
  tables: [own.projects, own.jobs, own.runs],
  functions: [shout],
  triggers: [own.shouting],
  views: [
    view("job_titles", { tables: [own.jobs] }, (q) =>
      q.jobs.find({ select: ["id", "title", "tenantId"] }),
    ),
    materializedView("kept_jobs", { tables: [own.jobs] }, (q) =>
      q.jobs.find({ select: ["id", "title", "tenantId"] }),
    ),
  ],
});

async function rows(pool: DriverPool, query: string): Promise<readonly string[]> {
  return (await pool.execute(query)).rows.map((row) => String(row[0]));
}

/** Every relation, function, and type in `public` and `oke`, and whether `oke` is there. */
export async function leftovers(pool: DriverPool): Promise<readonly string[]> {
  return rows(
    pool,
    `select n.nspname || '.' || c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('public', 'oke') and c.relkind in ('r', 'v', 'm', 'S', 'i')
     union all select n.nspname || '.' || p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname in ('public', 'oke')
         and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
     union all select 'schema ' || nspname from pg_namespace where nspname = 'oke'
     order by 1`,
  );
}

async function inspect(opener: () => Promise<DriverPool>): Promise<readonly string[]> {
  const pool = await opener();
  try {
    return await leftovers(pool);
  } finally {
    await pool.close();
  }
}

/** Insert, read, both foreign keys, the series, `updatedAt`, the trigger, and factories. */
export async function plainScenario(opener: () => Promise<DriverPool>): Promise<void> {
  const h = await testing(opener(), { schema: plain });
  try {
    const project = await h.db.projects.insert({ name: "p" });
    const job = await h.db.jobs.insert({ title: "first", projectId: project.id });
    await h.db.runs.insert({ jobId: job.id });
    expect(job.title).toBe("FIRST");
    const next = await h.db.jobs.insert({ title: "second", projectId: project.id });
    expect(Number(next.number)).toBe(Number(job.number) + 1);
    expect(await h.db.jobs.count()).toBe(2);
    await expect(
      h.db.jobs.insert({ title: "orphan", projectId: crypto.randomUUID() }),
    ).rejects.toMatchObject({ kind: "foreign_key" });

    await Bun.sleep(5);
    await h.db.jobs.update({ where: { id: job.id }, set: { title: "renamed" } });
    const updated = await h.db.jobs.one({ where: { id: job.id } });
    expect(Date.parse(String(updated?.updatedAt))).toBeGreaterThan(
      Date.parse(String(job.updatedAt)),
    );

    const factories = h.factories({
      projects: (f) => ({ name: f.words(1) }),
      jobs: (f) => ({ title: f.words(1), projectId: f.ref("projects") }),
      runs: (f) => ({ jobId: f.ref("jobs") }),
    });
    await factories.runs.createMany(2);
    expect(await h.db.runs.count()).toBe(3);
  } finally {
    await h.close();
  }
  expect(await inspect(opener)).toEqual([]);
}

/** A second tenant sees nothing, the materialized view refreshes, and `isolation()` passes. */
export async function signedScenario(opener: () => Promise<DriverPool>): Promise<void> {
  // A failed apply, after the series got its counter table, leaves none of it.
  const failing = watched(await opener(), /^create policy/).pool;
  await expect(testing(failing, { schema: signed, with: { kind: "user" } })).rejects.toThrow(
    "injected failure",
  );
  await failing.close();
  expect(await inspect(opener)).toEqual([]);

  const h = await testing(opener(), { schema: signed, with: { kind: "user" } });
  try {
    const db = h.db.for({ tenantId: A });
    const project = await db.projects.insert({ name: "p" });
    const job = await db.jobs.insert({ title: "first", projectId: project.id });
    await db.runs.insert({ jobId: job.id });
    expect(await db.jobs.count()).toBe(1);
    expect(await db.views.jobTitles.find({ limit: 10 })).toHaveLength(1);
    const other = h.db.for({ tenantId: B });
    expect(await other.jobs.count()).toBe(0);
    expect(await other.projects.count()).toBe(0);
    expect(await other.views.jobTitles.find({ limit: 10 })).toEqual([]);
    const report = await h.isolation();
    expect(report.checked).toEqual(["projects", "jobs", "runs"]);
    expect(report.views).toEqual(["jobTitles", "keptJobs"]);
  } finally {
    await h.close();
  }
  expect(await inspect(opener)).toEqual([]);
}

/**
 * A `public.jobs` and a schema `oke` made by hand stay, an `oke.jobs` is OKM1894, and a failed
 * apply leaves no schema behind.
 */
export async function keptScenario(opener: () => Promise<DriverPool>): Promise<void> {
  const real = await opener();
  try {
    await real.execute("create table public.jobs (note text)");
    await real.execute("insert into public.jobs values ('mine')");
    const byHand = ["public.jobs"];

    // `close` is a no-op, so the hand-made table can be read after the harness.
    const open = (failOn?: RegExp): DriverPool =>
      new Proxy(watched(real, failOn).pool, {
        get: (target, key) =>
          key === "close" ? () => Promise.resolve() : (Reflect.get(target, key) as unknown),
      });

    const h = await testing(open(), { schema: plain });
    const project = await h.db.projects.insert({ name: "p" });
    await h.db.jobs.insert({ title: "a", projectId: project.id });
    await h.close();
    expect(await leftovers(real)).toEqual(byHand);

    await expect(testing(open(/^create trigger/), { schema: plain })).rejects.toThrow(
      "injected failure",
    );
    expect(await leftovers(real)).toEqual(byHand);

    await real.execute("create schema oke");
    const kept = await testing(open(), { schema: plain });
    await kept.close();
    expect(await leftovers(real)).toEqual([...byHand, "schema oke"]);

    await real.execute("create table oke.jobs (note text)");
    await expect(testing(open(), { schema: plain })).rejects.toMatchObject({ code: "OKM1894" });
    expect(await leftovers(real)).toEqual(["oke.jobs", ...byHand, "schema oke"]);

    expect(await rows(real, "select note from public.jobs")).toEqual(["mine"]);
  } finally {
    await real.close();
  }
}
