/**
 * One spelling for schema and DDL objects.
 *
 * Each removed form is OKM1120. The fix names the form that replaced it.
 */

import { expect, test } from "bun:test";

import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import "../src/dialects/pg/event/index.js";
import { eventTriggerType, fn, trigger, triggerType } from "../src/dialects/pg/fn/index.js";
import { extension } from "../src/dialects/pg/ext/index.js";
import { pgTrgm } from "../src/dialects/pg/ext/pg-trgm.js";
import { external, index, schema, sql, t, table } from "../src/dialects/pg/index.js";
import { tableOwner } from "../src/dialects/pg/owner.js";
import { manyThrough, morph } from "../src/dialects/pg/relations.js";
import { partition } from "../src/dialects/pg/partition.js";
import { view } from "../src/dialects/pg/view/index.js";
import { okid } from "../src/runtime/ids/okid-generator.js";
import { catalog } from "../src/contracts/catalog/build.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { connect } from "../src/runtime/pg/pglite.js";

function refused(run: () => unknown): OkmError {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected OKM1120");
}

function expectFix(error: OkmError, fix: string): void {
  expect(error.code).toBe("OKM1120");
  expect(error.fix?.summary).toContain(fix);
}

const notes = table("notes", { id: t.integer().primaryKey(), title: t.text() });
const touch = fn("touch", {
  returns: triggerType,
  language: "plpgsql",
  body: sql`begin return new; end`,
  dependsOn: [notes],
});
const guard = fn("guard", {
  returns: eventTriggerType,
  language: "plpgsql",
  body: sql`begin end`,
  dependsOn: [notes],
});

test("a table trigger refuses event keys, and an event trigger refuses table keys", () => {
  expectFix(
    refused(() =>
      trigger("x", {
        kind: "event",
        table: "notes",
        event: "sql_drop",
        calls: guard,
      } as never),
    ),
    "An event trigger takes no table key.",
  );
  expectFix(
    refused(() =>
      trigger("touch", {
        on: notes,
        timing: "before",
        events: ["update"],
        calls: touch,
        event: undefined,
      } as never),
    ),
    'Pass kind: "event"',
  );
  expectFix(
    refused(() =>
      trigger("touch", {
        on: notes,
        timing: "before",
        events: ["update"],
        calls: touch,
        enabled: false,
      } as never),
    ),
    'Pass kind: "event"',
  );
  expectFix(
    refused(() =>
      trigger("touch", {
        on: notes,
        timing: "before",
        events: ["update"],
        calls: touch,
        kind: "table",
      } as never),
    ),
    'Pass kind: "event", or omit kind.',
  );
  const declared = trigger("no_drops", {
    kind: "event",
    event: "sql_drop",
    tags: ["DROP TABLE"],
    calls: guard,
  });
  expect(declared.name).toBe("no_drops");
});

test("unique global and omitDefaults take one spelling", () => {
  expectFix(
    refused(() => t.text().unique({ global: true, reason: "ids come from the provider" } as never)),
    'Pass global: "reason".',
  );
  expectFix(
    refused(() => t.text().unique({ global: "r", reason: "x" } as never)),
    'Pass global: "reason".',
  );
  expectFix(
    refused(() => t.text().unique({ global: false } as never)),
    'Pass global: "reason".',
  );
  const column = t.text().unique({ global: "ids come from the provider" });
  expect(column).toBeDefined();
  expectFix(
    refused(() => table("notes", { id: t.integer() }, { omitDefaults: "reason" as never })),
    'Pass omitDefaults: { reason: "..." }.',
  );
  expect(table("notes", { id: t.integer() }, { omitDefaults: { reason: "reason" } })).toBeDefined();
});

test("schema defaults apply, and codecs and types are refused", async () => {
  expectFix(
    refused(() => schema({ tables: [notes], codecs: { bigint: "number" } } as never)),
    "Move bigint and numeric to defaults, or remove codecs.",
  );
  expectFix(
    refused(() => schema({ tables: [notes], types: "inferred" } as never)),
    "Remove types.",
  );
  const payments = table("payments", {
    id: t.identity(),
    cents: t.bigint({ as: "string" }),
  });
  const app = schema({
    tables: [payments],
    defaults: { bigint: "number" },
  });
  const pool = await openPglite();
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await pool.execute(statement);
    const db = await connect(pool, { schema: app });
    await db.connected;
    const row = await db.payments.insert({ cents: "12" });
    expect(typeof row.id).toBe("number");
    expect(typeof row.cents).toBe("string");
  } finally {
    await pool.close();
  }
});

test("SQL text refuses a bare string", () => {
  expectFix(
    refused(() => t.domain("email", t.text(), "value like '%@%'" as never)),
    "Pass sql`value like '%@%'`.",
  );
  expectFix(
    refused(() => t.text().defaultSql("now()")),
    "Pass .default(sql`...`).",
  );
  expect(t.timestamptz().defaultNow()).toBeDefined();
  expectFix(
    refused(() =>
      trigger("t", {
        on: notes,
        timing: "before",
        events: ["update"],
        calls: touch,
        when: "old.title is distinct from new.title",
      } as never),
    ),
    "Pass when: sql`...`.",
  );
  expectFix(
    refused(() =>
      fn("f", { returns: triggerType, language: "plpgsql", body: "begin end" as never }),
    ),
    "Pass body: sql`...`.",
  );
  expectFix(
    refused(
      () =>
        schema({
          tables: [
            table(
              "rooms",
              { id: t.integer(), during: t.tstzrange() },
              {
                exclusions: (columns: { readonly during: unknown }) => ({
                  no_overlap: {
                    on: [[columns.during, "overlaps"]],
                    where: "true" as never,
                  },
                }),
              },
            ),
          ],
        }).catalog,
    ),
    "Pass where: sql`...`.",
  );
  expectFix(
    refused(
      () =>
        schema({
          tables: [],
          views: [
            view("names", { tables: [] }, (q) =>
              q.sql({
                columns: [{ name: "title", type: t.text() }],
                query: "select title from notes" as never,
              }),
            ),
          ],
        }).catalog,
    ),
    "Pass q.sql({ query: sql`...` }).",
  );
});

test("external returns a marked copy and okid takes an object", () => {
  const users = table("users", { id: t.integer().primaryKey() });
  const marked = external(users);
  expect(marked).not.toBe(users);
  expect(tableOwner(users)).toBeUndefined();
  expect(tableOwner(marked)).toBe("external");
  expect(
    schema({ tables: [users] }).catalog.objects.some((object) => object.kind === "table"),
  ).toBe(true);
  expectFix(
    refused(() => okid(21 as never)),
    "Pass okid({ length: 21 }).",
  );
  expect(okid({ length: 21 })()).toHaveLength(21);
  expect(extension("citext").name).toBe("citext");
});

test("manyThrough and morph refuse the old order", () => {
  expectFix(
    refused(() => manyThrough("teams", { through: "memberships", from: "authorId" } as never)),
    'Pass manyThrough("teams", "memberships", { owner: "authorId", target: "teamId" }).',
  );
  expectFix(
    refused(() => morph("commentable" as unknown as ["tasks"])),
    'Pass morph(["tasks", "lists"]).',
  );
  expect(manyThrough("teams", "memberships", { owner: "authorId", target: "teamId" }).through).toBe(
    "memberships",
  );
  expect(morph(["tasks", "lists"]).morph?.targets).toEqual(["tasks", "lists"]);
});

test("a column modifier, table tenancy, and a partition entry refuse a non-object", () => {
  expectFix(
    refused(() => t.text().hidden("yes" as never)),
    "Pass { filterable: true }, or leave the options out.",
  );
  expectFix(
    refused(() => table("notes", { id: t.integer() }, { tenancy: "yes" as never })),
    'Pass global("reason") or { via: "parent" }.',
  );
  expectFix(
    refused(
      () =>
        schema({
          tables: [
            table(
              "regions",
              { id: t.integer(), region: t.text() },
              {
                primaryKey: ["id", "region"],
                partition: partition({ by: "list", key: "region" }),
                partitions: { eu: "yes" as never },
              },
            ),
          ],
        }).catalog,
    ),
    "Pass { in }, { from, to }, or { default: true }.",
  );
});

test("a gin index stores the operator class on the element, and unique gin is OKM1903", () => {
  const trgm = pgTrgm();
  const app = schema({
    extensions: [trgm],
    tables: [
      table(
        "notes",
        { title: t.text() },
        { indexes: (column) => [index(column.title.ops(trgm.ops.gin)).using("gin")] },
      ),
    ],
  });
  const stored = app.catalog.objects.find((object) => object.kind === "index");
  expect(stored?.kind === "index" ? stored.definition.method : undefined).toBe("gin");
  expect(stored?.kind === "index" ? stored.definition.elements?.[0]?.opclass : undefined).toBe(
    "gin_trgm_ops",
  );
  const unique = refused(() =>
    planMigration({
      before: catalog([]),
      after: schema({
        extensions: [trgm],
        tables: [
          table(
            "notes",
            { title: t.text() },
            { indexes: (column) => [index(column.title.ops(trgm.ops.gin)).using("gin").unique()] },
          ),
        ],
      }).catalog,
      name: "unique-gin",
    }),
  );
  expect(unique.code).toBe("OKM1903");
  const previous = {
    ...app.catalog,
    objects: app.catalog.objects.map((object) => {
      if (object.kind !== "index") return object;
      return {
        ...object,
        definition: {
          columns: object.definition.columns,
          unique: false,
          nameKey: object.definition.nameKey,
          expression: 'using gin ("title" gin_trgm_ops)',
        },
      };
    }),
  } as typeof app.catalog;
  const kept = planMigration({
    before: previous,
    after: app.catalog,
    name: "stored-tail",
  });
  expect(kept.steps.filter((step) => step.sql.includes("index"))).toEqual([]);
});
