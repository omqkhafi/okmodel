/**
 * The scratch replay, the optional PGlite package, and `okm pull` of what okmodel created.
 *
 * Each case is the closed loop from `closed-loop.ts`: apply a program, then
 * `check`, `migrate verify`, and a `pull` into an empty directory whose own
 * `check` has to pass.
 */

import { expect, test } from "bun:test";
import { join } from "node:path";

import { catalog } from "../src/contracts/catalog/build.js";
import { introspectSchema } from "../src/dialects/pg/introspect.js";
import { schema, table, t, index, sql } from "../src/dialects/pg/index.js";
import {
  columnTenancy,
  compositeTenancy,
  global as tenantGlobal,
  rlsTenancy,
} from "../src/runtime/tenancy/index.js";
import { catalogQuery, sealStoredChecks } from "../src/tooling/migrate/drift.js";
import { assertIndexImmutable } from "../src/tooling/migrate/index-rules.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { schemaAdvice } from "../src/tooling/migrate/schema-rules.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, pullDatabase, type LoopOptions, type LoopOutcome } from "./closed-loop.js";

const gate = await loadPostgresGate();
const blockPglite = join(import.meta.dir, "fixtures/block-pglite.ts");

async function passes(
  source: string,
  options: LoopOptions = {},
): Promise<Extract<LoopOutcome, { kind: "passed" }>> {
  const database = await createIsolatedDatabase();
  try {
    const outcome = await closedLoop(source, database.url, options);
    if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    return outcome;
  } finally {
    await database.close();
  }
}

const SCRATCH = `import { schema, sql, table, t, index } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";
import { archivable } from "okmodel/traits";

const users = table(
  "users",
  { id: t.identity(), email: t.text() },
  { traits: [archivable()], indexes: (c) => [index(sql\`lower(\${c.email})\`)] },
);

export default schema({ tables: [users], tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }) });
`;

postgresTest(
  gate,
  "without @electric-sql/pglite okm check skips the scratch checks, warns OKM2213, and exits as before",
  async () => {
    const done = await passes(SCRATCH, {
      preload: blockPglite,
      extra: [["check", "--json"]],
    });
    expect(done.outputs["check"]).toContain("warn OKM2213");
    expect(done.outputs["check"]).toContain("bun add -d @electric-sql/pglite");
    const json = JSON.parse(done.outputs["check --json"] ?? "{}") as {
      exit: number;
      data: { unverified?: { what: string; fix: string }[] };
    };
    expect(json.exit).toBe(0);
    expect(json.data.unverified?.length).toBeGreaterThan(0);
    expect(json.data.unverified?.[0]?.fix).toBe("bun add -d @electric-sql/pglite");
  },
  120_000,
);

postgresTest(
  gate,
  "with @electric-sql/pglite installed okm check reports nothing unverified",
  async () => {
    const done = await passes(SCRATCH);
    expect(done.outputs["check"]).not.toContain("OKM2213");
  },
  120_000,
);

const NOT_IMMUTABLE = `import { schema, sql, table, t, index } from "okmodel/pg";

const events = table(
  "events",
  { id: t.identity(), at: t.timestamptz() },
  { indexes: (c) => [index(sql\`(\${c.at}::date)\`)] },
);

export default schema({ tables: [events] });
`;

postgresTest(
  gate,
  "PostgreSQL refuses a non-immutable index expression at apply when PGlite is missing, and nothing is applied",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(NOT_IMMUTABLE, database.url, { preload: blockPglite });
      expect(outcome.kind).toBe("failed");
      if (outcome.kind !== "failed") return;
      expect(outcome.step).toBe("migrate apply");
      expect(outcome.detail).toContain("must be marked IMMUTABLE");
      const check = openPostgres(database.url);
      try {
        const rows = await check<
          { events: string | null }[]
        >`select to_regclass('events')::text as events`;
        expect(rows[0]?.events).toBeNull();
      } finally {
        await check.end({ timeout: 5 });
      }
    } finally {
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "with PGlite installed a non-immutable index expression stays OKM1848",
  async () => {
    const app = schema({
      tables: [
        table(
          "events",
          { id: t.identity(), at: t.timestamptz() },
          { indexes: (c) => [index(sql`(${c.at}::date)`)] },
        ),
      ],
    });
    const error = await assertIndexImmutable(app.catalog).catch((caught: unknown) => caught);
    expect((error as { code?: string }).code).toBe("OKM1848");
  },
  60_000,
);

const LOG_DDL = `import { fn, trigger, eventTriggerType } from "okmodel/fn";
import { schema, sql } from "okmodel/pg";
import { Enabled } from "okmodel/event";

const logIt = fn("log_ddl", {
  returns: eventTriggerType,
  language: "plpgsql",
  body: sql\`begin
  raise notice '%', tg_tag;
end\`,
});

const logDdl = trigger("log_ddl_end", { kind: "event", event: "ddl_command_end",
  tags: ["CREATE TABLE", "ALTER TABLE"],
  calls: logIt,
  enabled: Enabled.always,
});

export default schema({ tables: [], functions: [logIt], triggers: [logDdl] });
`;

postgresTest(
  gate,
  "migrate verify passes after an event trigger was applied, and pull of a database with only that trigger passes",
  async () => {
    const done = await passes(LOG_DDL);
    expect(done.outputs["migrate verify"]).toContain("an event trigger name is database-wide");
  },
  120_000,
);

postgresTest(
  gate,
  "migrate verify names a real event trigger that blocks the scratch replay",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(
        `import { fn, trigger, eventTriggerType } from "okmodel/fn";
import { schema, sql, table, t } from "okmodel/pg";
import "okmodel/event";

const notes = table("notes", { id: t.identity(), title: t.text() });
const block = fn("qa_block", {
  returns: eventTriggerType,
  language: "plpgsql",
  body: sql\`begin
  if current_query() like '%okm_check_%' then
    raise exception 'scratch ddl is blocked here';
  end if;
end\`,
});
const guard = trigger("qa_block_scratch", { kind: "event", event: "ddl_command_start", calls: block });

export default schema({ tables: [notes], functions: [block], triggers: [guard] });
`,
        database.url,
      );
      expect(outcome.kind).toBe("failed");
      if (outcome.kind !== "failed") return;
      expect(outcome.step).toBe("migrate verify");
      expect(outcome.detail).toContain("qa_block_scratch");
      expect(outcome.detail).toContain("scratch ddl is blocked here");
    } finally {
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "a guardDdl trigger on the target does not stop the scratch replay of a migration that drops",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(
        `import { schema, table, t } from "okmodel/pg";
import { Guard, guardDdl } from "okmodel/event";

const notes = table("notes", { id: t.identity(), title: t.text() });
export default schema({ tables: [notes], triggers: [guardDdl({ block: [Guard.drops, Guard.rewrites] })] });
`,
        database.url,
      );
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    } finally {
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "pull of rlsTenancy tables with a foreign key and a composite unique passes check",
  async () => {
    await passes(`import { rlsTenancy } from "okmodel/tenancy";
import { schema, table, t } from "okmodel/pg";

const orgs = table("orgs", { id: t.identity(), name: t.text() });
const notes = table(
  "notes",
  { id: t.identity(), title: t.text(), orgId: t.bigint().references("orgs") },
  { unique: { byTitle: ["orgId", "title"] } },
);

export default schema({ tables: [orgs, notes], tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }) });
`);
  },
  120_000,
);

postgresTest(
  gate,
  "pull of a range-partitioned timestamptz table passes check",
  async () => {
    await passes(`import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const events = table(
  "events",
  { id: t.integer(), occurredAt: t.timestamptz(), body: t.text() },
  {
    primaryKey: ["id", "occurredAt"],
    partition: partition({
      by: "range",
      key: "occurredAt",
      width: "month",
      timeZone: "Asia/Riyadh",
      origin: "2026-01-01",
      ahead: 3,
    }),
  },
);

export default schema({ tables: [events] });
`);
  },
  120_000,
);

postgresTest(
  gate,
  "pull of a table with watch and of a table with watch.feed passes check",
  async () => {
    await passes(`import { schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";

const orders = table("orders", { id: t.identity(), status: t.text() }, { watch: watch() });
const products = table(
  "products",
  { id: t.identity(), name: t.text() },
  { watch: watch({ feed: { keep: "7d" } }) },
);

export default schema({ tables: [orders, products] });
`);
  },
  120_000,
);

postgresTest(
  gate,
  "pull of a view over a tenant table passes check",
  async () => {
    await passes(`import { columnTenancy } from "okmodel/tenancy";
import { schema, table, t } from "okmodel/pg";
import { view } from "okmodel/view";

const notes = table("notes", { id: t.identity(), title: t.text() });
const openNotes = view("open_notes", { tables: [notes] }, (q) =>
  q.notes.find({ select: ["id", "title", "tenantId"] }),
);

export default schema({
  tables: [notes],
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  views: [openNotes],
});
`);
  },
  120_000,
);

postgresTest(
  gate,
  "an enum partial index passes check on the pulled project",
  async () => {
    await passes(`import { schema, sql, table, t, index } from "okmodel/pg";

const status = t.enum("qa_job_status", ["open", "done"]);
const jobs = table(
  "jobs",
  { id: t.identity(), status: status.default("open"), title: t.text() },
  { indexes: (c) => [index(c.title).where(sql\`\${c.status} = 'open'\`)] },
);

export default schema({ tables: [jobs] });
`);
  },
  120_000,
);

postgresTest(
  gate,
  "a database that already has the duplicate tenant unique shows it as drift and the plan drops it",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    try {
      const app = schema({
        tables: [table("notes", { id: t.identity(), title: t.text() })],
        tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
      });
      for (const step of planMigration({ before: catalog([]), after: app.catalog, name: "init" })
        .steps) {
        await admin.unsafe(step.sql);
      }
      await admin.unsafe(
        'alter table notes add constraint "notes_id_tenantId_key" unique (id, "tenantId")',
      );
      const runner = catalogQuery(admin as Parameters<typeof catalogQuery>[0]);
      const live = await sealStoredChecks(
        runner,
        await introspectSchema(runner, "public", "public"),
      );
      const steps = planMigration({ before: live, after: app.catalog, name: "next" }).steps.map(
        (step) => step.sql,
      );
      expect(steps.some((step) => step.includes('drop constraint "notes_id_tenantId_key"'))).toBe(
        true,
      );
    } finally {
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

const STRATEGIES = {
  columnTenancy: () => columnTenancy({ key: "tenantId", type: "uuid" }),
  rlsTenancy: () => rlsTenancy({ key: "tenantId", type: "uuid" }),
  compositeTenancy: () => compositeTenancy({ key: ["orgId", "workspaceId"], type: "uuid" }),
} as const;

for (const [name, tenancy] of Object.entries(STRATEGIES)) {
  for (const parent of ["a tenant table", "a global table"] as const) {
    const make = (indexed: boolean) => {
      const owners = table(
        "owners",
        { id: t.identity() },
        parent === "a global table" ? { tenancy: tenantGlobal("shared") } : {},
      );
      return schema({
        tables: [
          owners,
          table(
            "notes",
            { id: t.identity(), ownerId: t.bigint().references("owners") },
            indexed ? { indexes: (c) => [index(c.ownerId)] } : {},
          ),
        ],
        tenancy: tenancy(),
      });
    };
    const codes = (built: ReturnType<typeof make>): readonly string[] =>
      schemaAdvice(built, [], {}).advice.map((item) => item.code);
    test(`${name}: the index you write for a foreign key to ${parent} clears OKM2101, and no index still reports it`, () => {
      expect(codes(make(true))).not.toContain("OKM2101");
      expect(codes(make(false))).toContain("OKM2101");
    });
  }
}

postgresTest(
  gate,
  "okm check on a real columnTenancy schema does not report OKM2101 for a foreign key you indexed",
  async () => {
    const done = await passes(`import { columnTenancy, global } from "okmodel/tenancy";
import { index, schema, table, t } from "okmodel/pg";

const plans = table("plans", { id: t.identity() }, { tenancy: global("shared") });
const notes = table(
  "notes",
  { id: t.identity(), planId: t.bigint().references("plans") },
  { indexes: (c) => [index(c.planId)] },
);

export default schema({ tables: [plans, notes], tenancy: columnTenancy({ key: "tenantId", type: "uuid" }) });
`);
    expect(done.outputs["check"]).not.toContain("OKM2101");
  },
  120_000,
);

const REFERENCE_TENANT = `import { rlsTenancy, global } from "okmodel/tenancy";
import { index, schema, table, t } from "okmodel/pg";
import { view } from "okmodel/view";

const plans = table("plans", { id: t.identity(), name: t.text() }, { tenancy: global("shared plans") });
const orgs = table("orgs", { id: t.identity(), name: t.text() });
const notes = table(
  "notes",
  { id: t.identity(), title: t.text(), orgId: t.bigint().references("orgs"), planId: t.bigint().references("plans") },
  { unique: { byTitle: ["orgId", "title"] }, indexes: (c) => [index(c.planId), index(c.orgId)] },
);
const openNotes = view("open_notes", { tables: [notes] }, (q) =>
  q.notes.find({ select: ["id", "title", "tenantId"] }),
);

export default schema({
  tables: [plans, orgs, notes],
  views: [openNotes],
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
});
`;

postgresTest(
  gate,
  "pull of an rlsTenancy database declares rlsTenancy, identity, foreign keys, uniques, and views again",
  async () => {
    const done = await passes(REFERENCE_TENANT);
    const text = Object.values(done.pulled).join("\n");
    expect(done.pulled["schema.ts"]).toContain('rlsTenancy({ key: "tenantId", type: "uuid" })');
    expect(done.pulled["schema.ts"]).toMatch(/view\(\s*"open_notes"/);
    expect(done.pulled["tables/notes.ts"]).toContain("id: t.identity()");
    expect(done.pulled["tables/orgs.ts"]).toContain("id: t.identity()");
    expect(done.pulled["tables/notes.ts"]).toContain('.references("orgs"');
    expect(done.pulled["tables/notes.ts"]).toContain('.references("plans"');
    expect(done.pulled["tables/notes.ts"]).toContain('["orgId", "title"]');
    expect(done.pulled["tables/plans.ts"]).toContain("tenancy: global(");
    expect(text).not.toContain("tenantId: t.uuid()");
    expect(text).not.toContain("policies:");
    expect(done.outputs["check on the pulled project"]).not.toContain("OKM2102");
    expect(done.outputs["pull"]).not.toContain("not pulled yet\n  columns");
  },
  180_000,
);

postgresTest(
  gate,
  "pull of a tenant database OKM did not write keeps the key column and the policies as it found them",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    try {
      await admin.unsafe(`
        create table notes (
          id bigint generated always as identity,
          "tenantId" uuid not null,
          title text not null,
          primary key (id, "tenantId")
        );
        alter table notes enable row level security;
        create policy notes_tenant on notes using ("tenantId" = current_setting('my.tenant')::uuid);
      `);
      const pulled = await pullDatabase(database.url);
      expect(pulled.status).toBe(0);
      const text = Object.values(pulled.files).join("\n");
      expect(text).not.toContain("rlsTenancy(");
      expect(pulled.files["tables/notes.ts"]).toContain('"tenantId"');
      expect(pulled.files["tables/notes.ts"]).toContain("policies:");
    } finally {
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);
