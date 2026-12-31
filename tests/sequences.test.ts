/**
 * Sequence and counter plans without a server.
 *
 * The statements are what a later Postgres test applies. Refusals are the
 * planner checks.
 */

import { expect, test } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import type { CatalogObject } from "../src/contracts/catalog/types.js";
import { staticNamespace } from "../src/contracts/catalog/identity.js";
import {
  catalogHash,
  parseCatalog,
  serializeCatalog,
  startupHash,
} from "../src/contracts/catalog/document.js";
import { column, table as catalogTable } from "../src/contracts/catalog/object.js";
import { functionObject } from "../src/contracts/catalog/routine.js";
import { OkmError } from "../src/contracts/error.js";
import { compileCatalog } from "../src/dialects/pg/catalog-compile.js";
import { compileInputOf, effectiveTable } from "../src/dialects/pg/constraint-index.js";
import { add, coalesce, or } from "../src/dialects/pg/expr/index.js";
import { sealGenerated } from "../src/dialects/pg/generated-print.js";
import { schema, t, table, sql } from "../src/dialects/pg/index.js";
import { foldSeries, seriesMarker } from "../src/dialects/pg/seq/engine.js";
import { numbered, sequence } from "../src/dialects/pg/seq/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { describe } from "../src/tooling/migrate/schema-api.js";
import {
  recordedOwners,
  replayOwners,
  withOwners,
} from "../src/tooling/migrate/sequence-owners.js";
import { everyOption } from "./catalog-every-option.js";

const empty = catalog([]);

/** Schemas whose catalog is read more than once, with the hash 0.12.4 gave the first read. */
const REREAD: readonly (readonly [string, () => ReturnType<typeof schema>, string | undefined])[] =
  [
    [
      "a plain sequence",
      () => schema({ tables: [table("docs", { num: sequence({ start: 1000 }).column() })] }),
      "80bc171128070d7ae124ff68237d40e5b3579f4038a76404db09433600d32035",
    ],
    [
      "a named shared sequence",
      () =>
        schema({
          tables: [
            table("a", { num: sequence("shared").column() }),
            table("b", { num: sequence("shared").column() }),
          ],
        }),
      "c8e16cdfb25393b7d528b8c68c0328313c6e8e2bcf2a48faec750b39ddb48cdf",
    ],
    [
      "a counter with scope and reset",
      () =>
        schema({
          tables: [
            table("docs", {
              team: t.text(),
              issued: t.date(),
              num: sequence({ reset: "year" }).column({ scope: ["team"], resetBy: "issued" }),
            }),
          ],
        }),
      "aa68dc5e40e6ab3c566f6b53c75ed98902a245362c24eef4737cc4cd992aa0b3",
    ],
    [
      "a counter with a held when expression",
      () =>
        schema({
          tables: [
            table("docs", {
              n: t.integer(),
              num: sequence().column({ when: (c) => add(c.n as never, 1) }),
            }),
          ],
        }),
      undefined,
    ],
    [
      "an identity column",
      () => schema({ tables: [table("docs", { id: t.identity({ start: 5 }) })] }),
      "1bbe75948f1b93d4d54a0c4ca6637867deff25df7ec4174e3414be007e14d70d",
    ],
    [
      "a generated column",
      () =>
        schema({
          tables: [
            table("items", {
              a: t.integer(),
              total: t.integer().generated((c) => add(c.a!, c.a!)),
            }),
          ],
        }),
      "ef3825b26c93cebd377b5de6f3ff7ec660e1403ab1e20257ee2c0171bd0ea92a",
    ],
    [
      "a table with every option",
      everyOption,
      "7c3c4a657e94641537c5385bb5015273e63657c370791eec19cf9640d2e34d51",
    ],
  ];

test.each(REREAD)("%s compiles to the same catalog each time", (_name, build, hash) => {
  const built = build();
  // `schema.catalog` keeps its first compile. `connect()` compiles again from the same input.
  const again = () => compileCatalog(compileInputOf(built)!);
  const reads = [built.catalog, again(), again()];
  const texts = reads.map((read) => serializeCatalog(read));
  expect(texts[1]).toBe(texts[0]!);
  expect(texts[2]).toBe(texts[0]!);
  // A `when` expression stays a process-wide slot number, so its hash is not a constant.
  if (hash === undefined) return;
  // A second schema, because a catalog keeps the hash of the text it was first serialized as.
  const first = build().catalog;
  sealGenerated(first);
  expect(catalogHash(first)).toBe(hash);
});

test("compiling a catalog does not write to the column state", () => {
  const built = schema({
    tables: [
      table("docs", {
        n: t.integer(),
        num: sequence().column(),
        held: sequence().column({ scope: ["n"] }),
        twice: t.integer().generated((c) => add(c.n!, c.n!)),
      }),
    ],
  });
  const state = () =>
    [...effectiveTable(built, "docs")!.byField.values()].map((column) => ({
      ...column.state,
      generated: { ...column.state.generated },
    }));
  const before = state();
  void built.catalog;
  expect(state()).toEqual(before);
});

test("a table shared by two schemas prints each schema's own column names", () => {
  const items = table("items", {
    unitPrice: t.integer(),
    total: t.integer().generated((c) => add(c.unitPrice!, c.unitPrice!)),
  });
  const expression = (built: ReturnType<typeof schema>) => {
    sealGenerated(built.catalog);
    const found = built.catalog.objects.find(
      (object: CatalogObject) => object.kind === "column" && object.identity.name === "total",
    );
    return found?.kind === "column" ? found.definition.generated?.expression : undefined;
  };
  expect(expression(schema({ tables: [items] }))).toContain("unitPrice");
  expect(expression(schema({ tables: [items], casing: "snake" }))).toContain("unit_price");
});

test("numbered grows past the pad", () => {
  expect(numbered("number", { prefix: "INV-", pad: 6 }).text).toBe(
    `'INV-' || lpad("number"::text, greatest(6, length("number"::text)), '0')`,
  );
});

test("numbered quotes a prefix with a quote or a backslash as one literal", () => {
  const lpad = `lpad("number"::text, greatest(4, length("number"::text)), '0')`;
  expect(numbered("number", { prefix: "it's-", pad: 4 }).text).toBe(`'it''s-' || ${lpad}`);
  expect(numbered("number", { prefix: String.raw`a\b`, pad: 4 }).text).toBe(
    String.raw`E'a\\b'` + ` || ${lpad}`,
  );
  expect(numbered('we"ird', { prefix: "P", pad: 4 }).text).toContain('"we""ird"::text');
});

test("identity refuses scope, reset, and when", () => {
  expect(() => t.identity({ scope: ["tenantId"] } as never)).toThrow(OkmError);
  try {
    t.identity({ reset: "year" } as never);
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    expect((error as OkmError).code).toBe("OKM1060");
    expect((error as OkmError).message).toContain("sequence() from okmodel/seq");
  }
});

test("a native sequence is created before the table and owned by the column", () => {
  const built = schema({
    tables: [table("docs", { number: sequence({ start: 10, increment: 2 }).column() })],
  });
  const plan = planMigration({ before: empty, after: built.catalog, name: "native" });
  const sql = plan.steps.map((step) => step.sql);
  const sequenceAt = sql.findIndex((item) => item.startsWith("create sequence"));
  const tableAt = sql.findIndex((item) => item.startsWith("create table"));
  expect(sequenceAt).toBeGreaterThanOrEqual(0);
  expect(tableAt).toBeGreaterThan(sequenceAt);
  expect(sql.some((item) => item.includes("owned by"))).toBe(true);
  expect(sql.join("\n")).toContain("start 10");
  expect(sql.join("\n")).toContain("increment 2");
});

test("identity options are on the column and not a separate create sequence", () => {
  const built = schema({
    tables: [
      table("docs", {
        id: t.identity({ generated: "byDefault", start: 5, cache: 20 }),
      }),
    ],
  });
  const plan = planMigration({ before: empty, after: built.catalog, name: "identity" });
  const text = plan.steps.map((step) => step.sql).join("\n");
  expect(text).toContain("generated by default as identity");
  expect(text).toContain("start with 5");
  expect(text).toContain("cache 20");
  expect(text).not.toContain("create sequence");
});

test("a changed start is a warning and does not restart", () => {
  const before = schema({
    tables: [table("docs", { number: sequence({ start: 1 }).column() })],
  }).catalog;
  const after = schema({
    tables: [table("docs", { number: sequence({ start: 9 }).column() })],
  }).catalog;
  const plan = planMigration({ before, after, name: "start" });
  expect(plan.steps.map((step) => step.sql).join("\n")).not.toContain("restart");
  expect(plan.warnings?.some((item) => item.code === "OKM2120")).toBe(true);
});

test("min above max is refused", () => {
  const after = schema({
    tables: [table("docs", { number: sequence({ min: 5, max: 1 }).column() })],
  }).catalog;
  expect(() => planMigration({ before: empty, after, name: "bounds" })).toThrow(OkmError);
});

test("a counter plan creates a table, a definer, and a trigger", () => {
  const built = schema({
    tables: [
      table("docs", {
        tenantId: t.uuid().primaryKey(),
        number: sequence("doc_no", { start: 1 }).column({ scope: ["tenantId"] }),
      }),
    ],
  });
  const plan = planMigration({ before: empty, after: built.catalog, name: "counter" });
  const text = plan.steps.map((step) => step.sql).join("\n");
  expect(text).toContain("okm_ctr_doc_no");
  expect(text).toContain("security definer");
  expect(text).toContain("search_path");
  expect(text).toContain("before insert or update");
  expect(text).toContain("revoke all on table");
  expect(text).not.toContain("create sequence");
});

test("the next-function marker names the column's assign function, and the fold drops it", () => {
  const built = schema({
    tables: [
      table("issued", {
        tenantId: t.uuid().primaryKey(),
        number: sequence("docs").column({ scope: ["tenantId"] }),
      }),
    ],
  });
  const plan = planMigration({ before: empty, after: built.catalog, name: "mark" });
  const next = plan.steps.find((step) => step.sql.includes("okm_next_docs"));
  const assign = plan.steps.find((step) => step.sql.includes("okm_assign_docs_number"));
  const nextMark = seriesMarker(next?.sql ?? "");
  const assignMark = seriesMarker(assign?.sql ?? "");
  expect(nextMark?.column).toBe("number");
  expect(nextMark?.assign).toBe("okm_assign_docs_number");
  expect(nextMark?.index).toBe("okm_uq_docs_number");
  expect(nextMark?.assign).toBe(assignMark?.assign);
  expect(nextMark?.index).toBe(assignMark?.index);

  const namespace = staticNamespace("public");
  const provenance = { origin: "file" as const, name: "issued.ts" };
  const parent = { kind: "table" as const, namespace, name: "issued" };
  const folded = foldSeries(
    catalog([
      catalogTable({ namespace, name: "issued", provenance }),
      column({ parent, name: "number", dataType: "bigint", nullable: true, provenance }),
      functionObject({
        namespace,
        name: "okm_next_docs",
        language: "plpgsql",
        returns: "bigint",
        body: next?.sql ?? "",
        provenance,
      }),
      functionObject({
        namespace,
        name: "okm_assign_docs_number",
        language: "plpgsql",
        returns: "trigger",
        body: assign?.sql ?? "",
        provenance,
      }),
      catalogTable({ namespace, name: "okm_ctr_docs", provenance }),
    ]),
  );
  expect(folded.objects.some((object) => object.kind === "function")).toBe(false);
  expect(
    folded.objects.some(
      (object) => object.kind === "table" && object.identity.name === "okm_ctr_docs",
    ),
  ).toBe(false);
  const kept = folded.objects.find(
    (object) => object.kind === "column" && object.identity.name === "number",
  );
  expect(kept?.kind === "column" && kept.definition.series?.name).toBe("docs");
});

test("a when expression containing $okm$ does not close the dollar quote", () => {
  const built = schema({
    tables: [
      table("issued", {
        ready: t.boolean(),
        number: sequence("docs").column({ when: () => sql`$okm$` }),
      }),
    ],
  });
  const plan = planMigration({ before: empty, after: built.catalog, name: "tag" });
  const assign = plan.steps.find((step) => step.sql.includes("okm_assign_docs_number"));
  expect(assign?.sql).toContain("$okm$");
  expect(assign?.sql).toContain("as $okm1$");
  expect(assign?.sql.endsWith("$okm1$")).toBe(true);
});

/** A counter condition, and the test its trigger function runs. The hash is what main gives. */
const CONDITIONS = [
  {
    name: "or()",
    when: (c: { readonly n: never }) => or([sql`${c.n} > 1`]),
    printed: 'if not (((NEW."n" > 1))) then',
  },
  {
    name: "coalesce()",
    when: (c: { readonly b: never }) => coalesce(c.b, false),
    printed: 'if not (coalesce(NEW."b", false)) then',
  },
  {
    name: "a sql fragment",
    when: (c: { readonly n: never }) => sql`${c.n} > 1`,
    printed: 'if not (NEW."n" > 1) then',
    hash: "787908f7173d2bc56c808262e495cb876eb7f01cd45aaa386da67102798fdc34",
  },
];

/** A schema with one scoped counter and the condition. */
function conditional(when: unknown) {
  return schema({
    tables: [
      table("docs", {
        team: t.text(),
        n: t.integer(),
        b: t.boolean().nullable(),
        num: sequence().column({ scope: ["team"], when: when as never }),
      }),
    ],
  });
}

test.each(CONDITIONS)("a counter when with $name is printed in the trigger", (condition) => {
  const built = conditional(condition.when);
  const plan = planMigration({ before: empty, after: built.catalog, name: "when" });
  const text = plan.steps.map((step) => step.sql).join("\n");
  expect(text).toContain(condition.printed);
  expect(text).not.toContain("#");
  if (condition.hash !== undefined) expect(catalogHash(built.catalog)).toBe(condition.hash);
});

test("describe() prints a counter condition written with a helper", () => {
  const built = conditional((c: { readonly b: never }) => coalesce(c.b, false));
  const text = JSON.stringify(describe(built));
  expect(text).toContain('coalesce(\\"b\\", false)');
  expect(text).not.toContain("\ue001");
});

test("a counter condition that was not printed has no catalog hash", () => {
  const built = conditional((c: { readonly b: never }) => coalesce(c.b, false));
  expect(() => catalogHash(built.catalog)).toThrow(/unprinted counter condition/);
  sealGenerated(built.catalog);
  expect(catalogHash(built.catalog)).toHaveLength(64);
});

/**
 * What a 0.12.4 snapshot holds for a `coalesce()` condition, as JSON text: `#`, U+E000, and
 * the slot it had in the process that ran `okm`. The hash is the head 0.12.4 recorded in
 * `okm_meta` for this schema.
 */
const STORED_PLACEHOLDER = '"#\\ue0000"';
const HASH_0_12_4 = "abe6d587ed0fe300c0fc2546247483221dc496cbb34152d40d608d731cfae0a7";

test("a stored placeholder counter condition keeps its hash and is replaced by a plan", () => {
  const declared = () =>
    schema({
      tables: [
        table("billed", {
          id: t.identity(),
          team: t.text(),
          paid: t.boolean().nullable(),
          number: sequence().column({
            scope: ["team"],
            when: ((c: { readonly paid: never }) => coalesce(c.paid, false)) as never,
          }),
        }),
      ],
    }).catalog;
  // This process holds conditions of its own, so a stored index can name one of its slots.
  const printed = declared();
  sealGenerated(printed);
  const stored = parseCatalog(
    serializeCatalog(printed).replace(
      JSON.stringify('coalesce("paid", false)'),
      STORED_PLACEHOLDER,
    ),
  );
  expect(serializeCatalog(stored)).toContain(STORED_PLACEHOLDER);
  expect(startupHash(stored)).toBe(HASH_0_12_4);
  expect(catalogHash(stored)).toHaveLength(64);

  const plan = planMigration({ before: stored, after: declared(), name: "repair" });
  expect(plan.steps.map((step) => step.kind)).toEqual([
    "replace-function",
    "drop-trigger",
    "replace-function",
    "create-trigger",
  ]);
  const text = plan.steps.map((step) => step.sql).join("\n");
  expect(text).toContain('if not (coalesce(NEW."paid", false)) then');
  expect(text).not.toContain("#");
});

test("ALTER SEQUENCE, a trigger, and a unique index on an existing table do not block readers", () => {
  const before = schema({
    tables: [table("issued", { id: t.integer().primaryKey(), tenantId: t.uuid() })],
  }).catalog;
  const after = schema({
    tables: [
      table("issued", {
        id: t.integer().primaryKey(),
        tenantId: t.uuid(),
        number: sequence("docs").column({ scope: ["tenantId"] }),
      }),
    ],
  }).catalog;
  const plan = planMigration({ before, after, name: "seed" });
  const trigger = plan.steps.find((step) => step.kind === "create-trigger");
  const index = plan.steps.find((step) => step.kind === "create-index");
  expect(trigger?.sql).toContain("create trigger");
  expect(index?.sql).toContain("create unique index");
  expect(trigger?.weight).toBeUndefined();
  expect(index?.weight).toBeUndefined();

  const nativeBefore = schema({
    tables: [table("docs", { number: sequence({ increment: 1 }).column() })],
  }).catalog;
  const nativeAfter = schema({
    tables: [table("docs", { number: sequence({ increment: 5 }).column() })],
  }).catalog;
  const altered = planMigration({ before: nativeBefore, after: nativeAfter, name: "alter" });
  const alteredStep = altered.steps.find((step) => step.kind === "alter-sequence");
  expect(alteredStep?.weight).toBeUndefined();
  expect(alteredStep?.lock).toBe("SHARE ROW EXCLUSIVE");
});

const docs = () =>
  schema({ tables: [table("docs", { number: sequence().column(), title: t.text() })] }).catalog;

test("a recorded owner changes no hash, and a snapshot keeps it", () => {
  const declared = docs();
  const recorded = withOwners(
    declared,
    new Map([["docs_number_seq", { table: "docs", column: "number" }]]),
  );
  expect(startupHash(recorded)).toBe(startupHash(declared));
  expect(catalogHash(recorded)).toBe(catalogHash(declared));
  expect(recordedOwners(parseCatalog(serializeCatalog(recorded)))).toEqual(
    recordedOwners(recorded),
  );
  expect(recordedOwners(declared)).toBeUndefined();
});

test("the owner of a sequence follows the statements of a migration", () => {
  const replay = (...statements: string[]) =>
    Object.fromEntries(
      replayOwners(
        new Map(),
        statements.map((item) => ({ sql: item })),
      ),
    );
  const owned = `alter sequence "public"."s" owned by "public"."ev"."seq"`;
  expect(replay(owned)).toEqual({ s: { table: "ev", column: "seq" } });
  expect(
    replay(
      owned,
      `alter table "public"."ev" rename to "log"`,
      `alter table "public"."log" rename column "seq" to "n"`,
    ),
  ).toEqual({ s: { table: "log", column: "n" } });
  for (const gone of [
    `alter sequence if exists "public"."s" owned by none`,
    `alter table "public"."ev" drop column "seq"`,
    `drop table "public"."ev"`,
    `drop sequence "public"."s"`,
  ]) {
    expect(replay(owned, gone)).toEqual({});
  }
});

test("a sequence with no recorded owner is dropped, and an owned one is not", () => {
  const owner = new Map([["docs_number_seq", { table: "docs", column: "number" }]]);
  const drops = (owners: typeof owner) =>
    planMigration({ before: withOwners(docs(), owners), after: empty, name: "gone" }).steps.filter(
      (step) => step.kind === "drop-sequence",
    );
  expect(drops(owner)).toEqual([]);
  expect(drops(new Map())).toHaveLength(1);
});
