/**
 * An identity column inside a composite primary key, through the closed loop with rows.
 *
 * The rule: an identity builder is its own primary key only when the table has no `primaryKey` list
 * that holds it. When the list holds it, the list is the key. Each variant runs `generate init`,
 * `migrate apply`, seed, `generate`, `migrate apply`, `check`, `migrate check`, `pull`, `check` on
 * the pulled project, and a baseline on it, then reads what the server stores and what `pull` wrote.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, type LoopOutcome } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Passed = Extract<LoopOutcome, { kind: "passed" }>;

/** Runs the loop and fails with the step that broke. */
async function run(
  url: string,
  first: string,
  next: string,
  seed: readonly string[],
  extra: {
    readonly script?: string;
    readonly allow?: readonly string[];
    readonly capture?: readonly (readonly string[])[];
  } = {},
): Promise<Passed> {
  const outcome = await closedLoop(first, url, {
    baseline: true,
    ...(extra.script === undefined ? {} : { script: extra.script }),
    evolve: {
      seed,
      next,
      ...(extra.capture === undefined ? {} : { capture: extra.capture }),
      generate: (extra.allow ?? []).flatMap((code) => [
        "--allow",
        `${code}=the key is rebuilt on purpose`,
      ]),
    },
  });
  if (outcome.kind !== "passed") {
    throw new Error(
      `closed loop ${outcome.kind}${"step" in outcome ? ` at ${outcome.step}` : ""}: ${"detail" in outcome ? outcome.detail : ""}`,
    );
  }
  return outcome;
}

/** The text of the pulled file for one table. */
function pulledTable(outcome: Passed, name: string): string {
  const entry = Object.entries(outcome.pulled).find(([path]) => path.endsWith(`${name}.ts`));
  if (entry === undefined)
    throw new Error(`pull wrote no ${name}.ts: ${Object.keys(outcome.pulled).join(", ")}`);
  return entry[1];
}

/** What the server stores for the key of `notes`: its columns, and which one is identity. */
async function storedKey(
  url: string,
  table: string,
): Promise<{ readonly key: string; readonly identity: readonly string[] }> {
  const sql = openPostgres(url);
  try {
    const [key] = await sql.unsafe(
      `select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = '"${table}"'::regclass and contype = 'p'`,
    );
    const identity = await sql.unsafe(
      `select attname from pg_attribute where attrelid = '"${table}"'::regclass and attidentity <> '' order by attnum`,
    );
    return { key: String(key?.def), identity: identity.map((row) => String(row.attname)) };
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const SEED_PLAIN = [`insert into notes ("orgId", note) values (1, 'a'), (1, 'b')`];

/** A schema with one `notes` table. */
function notesProgram(builder: string, extra: boolean): string {
  return `import { schema, table, t } from "okmodel/pg";

const notes = table(
  "notes",
  { orgId: t.integer(), seq: ${builder}, note: t.text()${extra ? ", extra: t.text().nullable()" : ""} },
  { primaryKey: ["orgId", "seq"] },
);
export default schema({ tables: [notes] });
`;
}

const INSERT_SCRIPT = `import { connect } from "okmodel/pg/postgresjs";
import schema from "./schema.ts";

await using db = connect(process.env.DATABASE_URL!, { schema });
const row = await db.notes.insert({ orgId: 1, note: "z" });
console.log(JSON.stringify({ seq: row.seq }));
`;

for (const [title, builder, pulled, type] of [
  ["bigint", "t.identity()", "t.identity()", "bigint"],
  ["integer", "t.integerIdentity()", "t.integerIdentity()", "integer"],
] as const) {
  postgresTest(
    gate,
    `composite key (orgId, seq) with a ${title} identity column applies, checks ok, and pulls back`,
    async () => {
      const database = await createIsolatedDatabase();
      try {
        const outcome = await run(
          database.url,
          notesProgram(builder, false),
          notesProgram(builder, true),
          SEED_PLAIN,
          { script: INSERT_SCRIPT },
        );
        const stored = await storedKey(database.url, "notes");
        expect(stored.key).toBe('PRIMARY KEY ("orgId", seq)');
        expect(stored.identity).toEqual(["seq"]);
        const sql = openPostgres(database.url);
        try {
          const [column] = await sql.unsafe(
            "select data_type from information_schema.columns where table_name = 'notes' and column_name = 'seq'",
          );
          expect(column?.data_type).toBe(type);
        } finally {
          await sql.end({ timeout: 5 });
        }
        // The seeded rows took 1 and 2, so the next insert takes 3.
        expect(JSON.parse(outcome.outputs.script?.trim().split("\n").at(-1) ?? "{}")).toEqual({
          seq: type === "integer" ? 3 : "3",
        });
        const file = pulledTable(outcome, "notes");
        expect(file).toContain(`seq: ${pulled},`);
        expect(file).toContain('primaryKey: ["orgId", "seq"],');
      } finally {
        await database.close();
      }
    },
    240_000,
  );
}

const TENANTS = [
  {
    title: "columnTenancy",
    import: 'import { columnTenancy } from "okmodel/tenancy";',
    tenancy: 'columnTenancy({ key: "tenantId", type: "uuid" })',
    keys: ["tenantId"],
    seed: ["'01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21'"],
    key: 'PRIMARY KEY (id, "tenantId")',
  },
  {
    title: "compositeTenancy",
    import: 'import { compositeTenancy } from "okmodel/tenancy";',
    tenancy: 'compositeTenancy({ key: ["orgId", "teamId"], type: "uuid" })',
    keys: ["orgId", "teamId"],
    seed: ["'01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21'", "'01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c22'"],
    key: 'PRIMARY KEY (id, "orgId", "teamId")',
  },
  {
    title: "rlsTenancy",
    import: 'import { rlsTenancy } from "okmodel/tenancy";',
    tenancy: 'rlsTenancy({ key: "tenantId", type: "uuid" })',
    keys: ["tenantId"],
    seed: ["'01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21'"],
    key: 'PRIMARY KEY (id, "tenantId")',
  },
] as const;

for (const tenant of TENANTS) {
  postgresTest(
    gate,
    `${tenant.title} table with id: t.identity() applies, checks ok, and pulls back with its identity column`,
    async () => {
      const database = await createIsolatedDatabase();
      try {
        const program = (extra: boolean): string => `import { schema, table, t } from "okmodel/pg";
${tenant.import}

const notes = table("notes", { id: t.identity(), note: t.text()${extra ? ", extra: t.text().nullable()" : ""} });
export default schema({ tenancy: ${tenant.tenancy}, tables: [notes] });
`;
        const keyColumns = tenant.keys.map((key) => `"${key}"`).join(", ");
        const outcome = await run(database.url, program(false), program(true), [
          `insert into notes (${keyColumns}, note) values (${tenant.seed.join(", ")}, 'a'), (${tenant.seed.join(", ")}, 'b')`,
        ]);
        const stored = await storedKey(database.url, "notes");
        expect(stored.key).toBe(tenant.key);
        expect(stored.identity).toEqual(["id"]);
        const file = pulledTable(outcome, "notes");
        expect(file).toContain("id: t.identity(),");
        if (tenant.title === "rlsTenancy") {
          // Pull recognises this tenancy and writes the table as the author wrote it.
          expect(file).not.toContain("primaryKey");
          expect(Object.values(outcome.pulled).join("\n")).toContain("rlsTenancy");
        } else {
          // Pull does not recognise column or composite tenancy, so the key columns are written out.
          expect(file).toContain(
            `primaryKey: ["id", ${tenant.keys.map((key) => `"${key}"`).join(", ")}],`,
          );
        }
      } finally {
        await database.close();
      }
    },
    240_000,
  );
}

postgresTest(
  gate,
  "evolution up: a single identity key becomes the composite key (orgId, seq), rows kept and the sequence continues",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const single = `import { schema, table, t } from "okmodel/pg";

const notes = table("notes", { seq: t.identity(), orgId: t.integer(), note: t.text() });
export default schema({ tables: [notes] });
`;
      const outcome = await run(
        database.url,
        single,
        notesProgram("t.identity()", false),
        SEED_PLAIN,
        { script: INSERT_SCRIPT, allow: ["OKM1528"], capture: [["migrate", "plan"]] },
      );
      const plan = outcome.outputs["evolve capture migrate plan"] ?? "";
      expect(plan).toContain('drop constraint "notes_pkey"');
      expect(plan).toContain(
        'create unique index concurrently "notes_pkey" on "public"."notes" ("orgId", "seq");',
      );
      expect(plan).toContain('add constraint "notes_pkey" primary key using index "notes_pkey";');
      const stored = await storedKey(database.url, "notes");
      expect(stored.key).toBe('PRIMARY KEY ("orgId", seq)');
      expect(stored.identity).toEqual(["seq"]);
      const sql = openPostgres(database.url);
      try {
        const rows = await sql.unsafe("select seq::text as seq, note from notes order by seq");
        expect(rows.map((row) => `${String(row.seq)}:${String(row.note)}`)).toEqual([
          "1:a",
          "2:b",
          "3:z",
        ]);
      } finally {
        await sql.end({ timeout: 5 });
      }
      expect(pulledTable(outcome, "notes")).toContain('primaryKey: ["orgId", "seq"],');
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "evolution down: the composite key (orgId, seq) becomes a single identity key, rows kept and the sequence continues",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const single = `import { schema, table, t } from "okmodel/pg";

const notes = table("notes", { seq: t.identity(), orgId: t.integer(), note: t.text() });
export default schema({ tables: [notes] });
`;
      const outcome = await run(
        database.url,
        notesProgram("t.identity()", false),
        single,
        SEED_PLAIN,
        { script: INSERT_SCRIPT, allow: ["OKM1528"], capture: [["migrate", "plan"]] },
      );
      const plan = outcome.outputs["evolve capture migrate plan"] ?? "";
      expect(plan).toContain('drop constraint "notes_pkey"');
      expect(plan).toContain(
        'create unique index concurrently "notes_pkey" on "public"."notes" ("seq");',
      );
      expect(plan).toContain('add constraint "notes_pkey" primary key using index "notes_pkey";');
      const stored = await storedKey(database.url, "notes");
      expect(stored.key).toBe("PRIMARY KEY (seq)");
      expect(stored.identity).toEqual(["seq"]);
      const sql = openPostgres(database.url);
      try {
        const rows = await sql.unsafe("select seq::text as seq, note from notes order by seq");
        expect(rows.map((row) => `${String(row.seq)}:${String(row.note)}`)).toEqual([
          "1:a",
          "2:b",
          "3:z",
        ]);
      } finally {
        await sql.end({ timeout: 5 });
      }
      const file = pulledTable(outcome, "notes");
      expect(file).toContain("seq: t.identity(),");
      expect(file).not.toContain("primaryKey");
    } finally {
      await database.close();
    }
  },
  240_000,
);
