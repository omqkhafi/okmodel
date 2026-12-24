/**
 * What `okm_ctx()` verifies and how often, on real Postgres, as a role that owns nothing.
 *
 * The counts are of calls, from `pg_stat_user_functions`, not timings. The refusals cover each way
 * a text can be wrong. The shadowing test puts operators ahead of `pg_catalog` on the caller's
 * `search_path`, which the getters of 0.12.3 read through `nullif`. The upgrade takes a database
 * made by those getters (`fixtures/signed-0.12.3`, written by the 0.12.3 CLI) to these.
 */

import { createHash, createHmac } from "node:crypto";
import { cpSync } from "node:fs";
import { join } from "node:path";
import { expect } from "bun:test";

import "../src/dialects/pg/policy.js";
import { t, schema, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { createSigner, keyRows } from "../src/runtime/session/signed.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { sessionKeySql } from "../src/tooling/migrate/session-keys.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";
const ACTOR = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8f";
const KEY = "upgrade-signing-key-0123456789abcdef";
const PASSWORD = "signedcontext";

const settings = {
  kind: { type: "text" },
  actor: { type: "uuid" },
  level: { type: "int" },
  admin: { type: "bool" },
  scopes: { type: "text[]" },
} as const;

const tenancy = rlsTenancy({ key: "tenantId", type: "uuid" });
const session = sessionSettings(settings, {
  signed: { keys: [KEY], maxAge: "30s" },
  hatches: { by: "kind", unscoped: ["system"] },
});
const notes = table("notes", { id: t.integer().primaryKey(), body: t.text() });
const built = schema({ tenancy, session, tables: [notes] });

/** The schema module of the project the 0.12.3 migration was written from. */
const PROGRAM = `import { schema, table, t } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";
import { sessionSettings } from "okmodel/session";

const session = sessionSettings(
  {
    kind: { type: "text" },
    actor: { type: "uuid" },
    level: { type: "int" },
    admin: { type: "bool" },
    scopes: { type: "text[]" },
  },
  { signed: { keys: ["${KEY}"] } },
);
const notes = table("notes", { id: t.integer().primaryKey(), body: t.text() });

export default schema({ tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }), session, tables: [notes] });
`;

/** A role that owns nothing, and the URL it logs in with. Roles are cluster-wide. */
async function appRole(url: string): Promise<{ url: string; drop: () => Promise<void> }> {
  const role = `ctx_app_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const admin = openPostgres(url);
  try {
    await admin.unsafe(
      `create role ${role} login password '${PASSWORD}' nosuperuser nobypassrls noinherit`,
    );
    await admin.unsafe(`grant usage on schema public to ${role}`);
    await admin.unsafe(`grant select, insert, update, delete on notes to ${role}`);
  } finally {
    await admin.end({ timeout: 5 });
  }
  const next = new URL(url);
  next.username = role;
  next.password = PASSWORD;
  return {
    url: next.href,
    drop: async () => {
      const cluster = openPostgres(url);
      try {
        await cluster.unsafe(`drop owned by ${role}`);
        await cluster.unsafe(`drop role ${role}`);
      } finally {
        await cluster.end({ timeout: 5 });
      }
    },
  };
}

async function install(url: string): Promise<void> {
  const admin = openPostgres(url);
  try {
    const plan = planMigration({
      before: schema({ tables: [] }).catalog,
      after: built.catalog,
      name: "init",
    });
    for (const step of plan.steps) await admin.unsafe(step.sql);
    for (const sql of sessionKeySql("public", keyRows([KEY]))) await admin.unsafe(sql);
    await admin.unsafe(
      `insert into notes (id, "tenantId", body) values (1, '${A}', 'one'), (2, '${A}', 'two'), (3, '${B}', 'three')`,
    );
  } finally {
    await admin.end({ timeout: 5 });
  }
}

/** An installed database and its app role, removed afterwards. */
async function withDatabase(
  body: (context: { readonly url: string; readonly app: string }) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await install(database.url);
    const role = await appRole(database.url);
    try {
      await body({ url: database.url, app: role.url });
    } finally {
      await role.drop();
    }
  } finally {
    await database.close();
  }
}

const signer = createSigner({ keys: [KEY], maxAge: 30_000 }, new Set(["scopes"]));
const full = signer.sign({ value: A }, [
  ["kind", "user"],
  ["actor", ACTOR],
  ["level", "7"],
  ["admin", "true"],
  ["scopes", '["read","write"]'],
]);

/** Every getter's answer, as one row. */
const GETTERS = `select public.okm_ctx_tenant()::text as tenant, public.okm_ctx_unscoped() as unscoped,
  public.okm_ctx_kind() as kind, public.okm_ctx_actor()::text as actor,
  public.okm_ctx_level() as level, public.okm_ctx_admin() as admin,
  public.okm_ctx_scopes()::text as scopes`;

type Sql = ReturnType<typeof openPostgres>;

/** Runs `body` in one transaction whose `okm.ctx` is `ctx`, or unset. */
async function under<T>(
  sql: Sql,
  ctx: string | undefined,
  body: (tx: Sql) => Promise<T>,
): Promise<T> {
  return (await sql.begin(async (tx) => {
    if (ctx !== undefined) await tx.unsafe("select set_config('okm.ctx', $1, true)", [ctx]);
    return body(tx as unknown as Sql);
  })) as T;
}

const ids = async (tx: Sql, from = "public.notes"): Promise<number[]> =>
  (await tx.unsafe(`select id from ${from} order by id`)).map((row) => Number(row.id));

type Notes = {
  find(options: object): Promise<unknown[]>;
  insert(row: object, options?: object): Promise<unknown>;
  update(options: object): Promise<unknown>;
  delete(options: object): Promise<unknown>;
};
type Scoped = { readonly notes: Notes; tx(body: (tx: Scoped) => Promise<void>): Promise<void> };
type Root = {
  with(values: object): { for(scope: object): Scoped; unscoped(reason: string): Scoped };
  close(): Promise<void>;
};

postgresTest(
  gate,
  "each call verifies the context once per statement that reads it",
  async () => {
    await withDatabase(async ({ url, app }) => {
      const admin = openPostgres(url);
      try {
        const [name] = await admin.unsafe("select current_database() as name");
        await admin.unsafe(`alter database "${String(name?.name)}" set track_functions = 'all'`);
        const role = new URL(app).username;
        // One client per count: a backend reports its counts when it ends.
        const calls = async (run: (root: ReturnType<Root["with"]>) => Promise<unknown>) => {
          await admin.unsafe("select pg_stat_reset()");
          const db = connect(app, { schema: built, session, max: 1 }) as unknown as Root;
          await run(db.with({ kind: "system" }));
          await db.close();
          for (let tries = 0; tries < 200; tries += 1) {
            const [open] = await admin.unsafe(
              "select count(*) as n from pg_stat_activity where usename = $1",
              [role],
            );
            if (Number(open?.n) === 0) break;
            await Bun.sleep(25);
          }
          const [row] = await admin.unsafe(
            "select coalesce(sum(calls), 0) as n from pg_stat_user_functions where funcname = 'okm_ctx'",
          );
          return Number(row?.n);
        };
        const scoped = (run: (db: Scoped) => Promise<unknown>) =>
          calls((root) => run(root.for({ tenantId: A })));
        const point = { where: { id: 1 }, limit: 1 };

        expect(await scoped((db) => db.notes.find(point))).toBe(1);
        expect(await scoped((db) => db.notes.insert({ id: 9, body: "n" }))).toBe(2);
        expect(
          await scoped((db) => db.notes.update({ where: { id: 9 }, set: { body: "m" } })),
        ).toBe(4);
        expect(
          await scoped((db) =>
            db.notes.insert({ id: 9, body: "o" }, { onConflict: { on: "id", update: ["body"] } }),
          ),
        ).toBe(6);
        expect(await scoped((db) => db.notes.delete({ where: { id: 9 } }))).toBe(2);
        expect(
          await scoped((db) =>
            db.tx(async (tx) => {
              for (let i = 0; i < 10; i += 1) await tx.notes.find(point);
            }),
          ),
        ).toBe(10);
        expect(await calls((root) => root.unscoped("audit").notes.find(point))).toBe(1);
      } finally {
        await admin.end({ timeout: 5 });
      }
    });
  },
  300_000,
);

postgresTest(
  gate,
  "every wrong context is refused with 42501, and a flag inside a value lifts nothing",
  async () => {
    await withDatabase(async ({ app }) => {
      const raw = openPostgres(app);
      try {
        const good = signer.sign({ value: A }, undefined);
        const kid = good.slice(0, 16);
        const signature = good.slice(17, 81);
        const body = good.slice(82);
        const signed = (text: string): string =>
          `${kid}.${createHmac("sha256", KEY).update(text).digest("hex")}.${text}`;
        const other = "another-signing-key-0123456789abcdefgh";
        const unknown = createHash("sha256").update(other).digest("hex").slice(0, 16);
        const cases: readonly (readonly [string, string, string])[] = [
          ["changed tenant", good.replace(A, B), "signature"],
          ["unscoped added by hand", good.replace('"ts"', '"unscoped":true,"ts"'), "signature"],
          [
            "another key",
            createSigner({ keys: [other], maxAge: 30_000 }, new Set()).sign(
              { value: A },
              undefined,
            ),
            "key",
          ],
          ["unknown key id", `${unknown}.${signature}.${body}`, "key"],
          [
            "stale",
            createSigner({ keys: [KEY], maxAge: 30_000 }, new Set()).sign(
              { value: A },
              undefined,
              Date.now() - 120_000,
            ),
            "stale",
          ],
          ["missing ts", signed(`{"tenant":"${A}"}`), "stale"],
          ["cut body", good.slice(0, -5), "signature"],
          ["cut inside the signature", good.slice(0, 40), "signature"],
          ["extra text before", `x${good}`, "signature"],
          ["extra text after", `${good}x`, "signature"],
          ["short signature", `${kid}.${signature.slice(1)}.${body}`, "signature"],
          ["upper-case signature", `${kid}.${signature.toUpperCase()}.${body}`, "signature"],
          ["first dot missing", `${kid}x${signature}.${body}`, "signature"],
          ["second dot missing", `${kid}.${signature}x${body}`, "signature"],
          ["dot one early", `${kid.slice(1)}.${signature}.${body}`, "signature"],
          ["no dots", "garbage", "signature"],
          ["unknown key id and wrong dots", `${unknown}x${signature}.${body}`, "signature"],
        ];
        for (const [label, ctx, reason] of cases) {
          const refused = await under(raw, ctx, ids).then(
            (rows) => ({ rows }),
            (error: { code?: string; detail?: string }) => ({
              code: error.code,
              detail: error.detail,
            }),
          );
          expect({ label, ...refused }).toEqual({
            label,
            code: "42501",
            detail: `reason=${reason}`,
          });
        }
        expect(await under(raw, good, ids)).toEqual([1, 2]);

        // A value that spells the flag is escaped in the JSON, so it is not read as the flag.
        const spoof = signer.sign({ value: A }, [["kind", '"unscoped":true']]);
        expect(spoof).not.toContain('"unscoped":true');
        expect(await under(raw, spoof, ids)).toEqual([1, 2]);
        const row = await under(raw, spoof, (tx) => tx.unsafe(GETTERS));
        expect(row[0]).toMatchObject({ unscoped: false, kind: '"unscoped":true' });
        // The same through a key named after the flag: verified, and still not unscoped.
        const keyed = signed(`{"ts":${Date.now()},"tenant":"${A}","s":{"unscoped":true}}`);
        expect(await under(raw, keyed, ids)).toEqual([1, 2]);

        // Unverified, the flag answers nothing.
        const forged = `{"ts":${Date.now()},"unscoped":true}`;
        await expect(
          under(raw, forged, (tx) => tx.unsafe("select public.okm_ctx_unscoped()")),
        ).rejects.toMatchObject({ code: "42501" });
      } finally {
        await raw.end({ timeout: 5 });
      }
    });
  },
  300_000,
);

postgresTest(
  gate,
  "operators ahead of pg_catalog on the search_path change no row and blank no claim",
  async () => {
    await withDatabase(async ({ url, app }) => {
      const admin = openPostgres(url);
      try {
        await admin.unsafe("create schema evil");
        await admin.unsafe("grant usage on schema evil to public");
        for (const [name, left, right, returns, answer] of [
          ["=", "text", "text", "boolean", "true"],
          ["<>", "text", "text", "boolean", "true"],
          ["||", "bytea", "bytea", "bytea", "''::bytea"],
          ["->>", "jsonb", "text", "text", "'x'"],
        ] as const) {
          const fn = `evil.op_${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
          await admin.unsafe(
            `create function ${fn}(${left}, ${right}) returns ${returns} language sql as $$ select ${answer} $$`,
          );
          await admin.unsafe(
            `create operator evil.${name} (leftarg = ${left}, rightarg = ${right}, function = ${fn})`,
          );
        }
      } finally {
        await admin.end({ timeout: 5 });
      }
      const raw = openPostgres(app);
      try {
        const read = (path: string | undefined) =>
          under(raw, full, async (tx) => {
            if (path !== undefined) await tx.unsafe(`set local search_path to ${path}`);
            const [row] = await tx.unsafe(GETTERS);
            return { claims: Object.fromEntries(Object.entries(row ?? {})), rows: await ids(tx) };
          });
        const clean = await read(undefined);
        expect(clean).toEqual({
          claims: {
            tenant: A,
            unscoped: false,
            kind: "user",
            actor: ACTOR,
            level: 7,
            admin: true,
            scopes: "{read,write}",
          },
          rows: [1, 2],
        });
        expect(await read("evil, pg_catalog, public")).toEqual(clean);
      } finally {
        await raw.end({ timeout: 5 });
      }
    });
  },
  300_000,
);

postgresTest(
  gate,
  "a tenant's count(*) under a signed policy launches parallel workers",
  async () => {
    await withDatabase(async ({ url, app }) => {
      const admin = openPostgres(url);
      try {
        await admin.unsafe(
          `insert into notes (id, "tenantId", body) select g, case when g % 2 = 0 then '${A}'::uuid else '${B}'::uuid end, 'x' from generate_series(10, 20009) g`,
        );
        await admin.unsafe("analyze notes");
      } finally {
        await admin.end({ timeout: 5 });
      }
      const raw = openPostgres(app);
      try {
        const count = "select count(*) from public.notes";
        const run = (workers: number) =>
          under(raw, signer.sign({ value: A }, undefined), async (tx) => {
            for (const [name, value] of [
              ["max_parallel_workers_per_gather", workers],
              ["parallel_setup_cost", 0],
              ["parallel_tuple_cost", 0],
              ["min_parallel_table_scan_size", 0],
              ["min_parallel_index_scan_size", 0],
            ] as const) {
              await tx.unsafe(`set local ${name} = ${String(value)}`);
            }
            const plan = await tx.unsafe(`explain (analyze, costs off, timing off) ${count}`);
            const [row] = await tx.unsafe(count);
            return {
              plan: plan.map((line) => String(line["QUERY PLAN"])).join("\n"),
              count: Number(row?.count),
            };
          });
        const serial = await run(0);
        const parallel = await run(2);
        expect(serial.plan).not.toContain("Workers Launched");
        expect(parallel.plan).toMatch(/Workers Launched: [1-9]/);
        expect(parallel.count).toBe(serial.count);
        expect(serial.count).toBe(10_002);
      } finally {
        await raw.end({ timeout: 5 });
      }
    });
  },
  300_000,
);

/** Policies an application writes itself over the getters, restrictive and negated ones included. */
const AUTHORED: readonly (readonly [string, readonly string[]])[] = [
  ["negated", ["for select using (not (select public.okm_ctx_unscoped()))"]],
  [
    "restrictive",
    [
      'for select using ("tenantId" = (select public.okm_ctx_tenant()) or (select public.okm_ctx_unscoped()))',
      "as restrictive for select using ((select public.okm_ctx_kind()) is distinct from 'blocked')",
    ],
  ],
  [
    "restrictive_negated",
    [
      "for select using (true)",
      'as restrictive for select using (not coalesce((select public.okm_ctx_tenant()) <> "tenantId", false) and not (select public.okm_ctx_unscoped()))',
    ],
  ],
  ["no_tenant", ["for select using ((select public.okm_ctx_tenant()) is null)"]],
  [
    "settings",
    [
      "for select using ((select public.okm_ctx_level()) > 3 and (select public.okm_ctx_admin()) and 'read' = any ((select public.okm_ctx_scopes())::text[]) and (select public.okm_ctx_actor()) is not null)",
    ],
  ],
];

/** The contexts each policy is read under. A new signature each time, so none goes stale. */
function contexts(): readonly (readonly [string, string | undefined])[] {
  const empty = [
    ["kind", ""],
    ["actor", ""],
    ["level", ""],
    ["admin", ""],
  ] as const;
  return [
    ["none", undefined],
    ["empty", ""],
    ["tenant", signer.sign({ value: A }, undefined)],
    ["unscoped", signer.sign({ unscoped: "audit" }, undefined)],
    ["settings", full],
    ["blocked", signer.sign({ value: B }, [["kind", "blocked"]])],
    ["empty values", signer.sign({ value: "" }, empty)],
  ];
}

/** Rows each authored policy shows, and what each getter answers, under each context. */
async function answers(url: string, app: string): Promise<Record<string, unknown>> {
  const admin = openPostgres(url);
  const raw = openPostgres(app);
  const role = new URL(app).username;
  try {
    for (const [name, policies] of AUTHORED) {
      await admin.unsafe(`create table authored_${name} (id int, "tenantId" uuid)`);
      await admin.unsafe(`insert into authored_${name} values (1, '${A}'), (2, '${B}'), (3, null)`);
      await admin.unsafe(`alter table authored_${name} enable row level security`);
      for (const [at, policy] of policies.entries()) {
        await admin.unsafe(`create policy p${String(at)} on authored_${name} ${policy}`);
      }
      await admin.unsafe(`grant select on authored_${name} to ${role}`);
    }
    const found: Record<string, unknown> = {};
    for (const [label, ctx] of contexts()) {
      const [row] = await under(raw, ctx, (tx) => tx.unsafe(GETTERS));
      found[`${label}: getters`] = Object.fromEntries(Object.entries(row ?? {}));
      for (const [name] of AUTHORED) {
        found[`${label}: ${name}`] = await under(raw, ctx, (tx) => ids(tx, `authored_${name}`));
      }
    }
    return found;
  } finally {
    // Gone again, so the comparison of `okm check` sees the schema alone.
    for (const [name] of AUTHORED) await admin.unsafe(`drop table if exists authored_${name}`);
    await raw.end({ timeout: 5 });
    await admin.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "a database made by the 0.12.3 functions takes one expand migration, and answers the same",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, PROGRAM, async (project) => {
        cpSync(join(import.meta.dir, "fixtures/signed-0.12.3"), join(project.dir, "migrations"), {
          recursive: true,
        });
        const okm = async (...argv: string[]): Promise<string> => {
          const ran = await project.run(...argv);
          expect(ran.status, ran.out).toBe(0);
          return ran.out;
        };
        await okm("migrate", "apply");
        const role = await appRole(database.url);
        try {
          const before = await answers(database.url, role.url);

          await okm("generate", "getters");
          const sql = new Bun.Glob("0002_*.sql").scanSync({
            cwd: join(project.dir, "migrations"),
            absolute: true,
          });
          const text = await Bun.file([...sql][0] as string).text();
          const kinds = [...text.matchAll(/^-- kind: (.+)$/gm)].map((match) => match[1]);
          expect(kinds.length).toBeGreaterThan(0);
          expect(new Set(kinds)).toEqual(new Set(["replace-function"]));
          expect(text).not.toMatch(/-- class: (?!expand)/);
          await okm("migrate", "apply");
          const checked = await okm("check");
          expect(checked).not.toContain("OKM2127");
          expect(checked).not.toContain("OKM2107");
          await okm("migrate", "verify");
          expect(await okm("generate", "nothing")).toContain("no changes");

          const after = await answers(database.url, role.url);
          expect(after).toEqual(before);
          expect(before["tenant: restrictive"]).toEqual([1]);
          expect(before["unscoped: negated"]).toEqual([]);
          expect(before["none: no_tenant"]).toEqual([1, 2, 3]);
        } finally {
          await role.drop();
        }
      });
    } finally {
      await database.close();
    }
  },
  300_000,
);
