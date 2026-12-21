/**
 * `schemaTables(app)` and `filtersJsonSchema(tables, table, spec)`: pure schema facts.
 *
 * The golden file holds a digest of what the base (5d6db990) printed for every field, operator,
 * and target of `validators(app).<table>.filters(spec)`. The new writer must print the same,
 * live and through a JSON round trip, except for the cases the two fixed bugs change.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/index.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { pgvector } from "../src/dialects/pg/ext/pgvector.js";
import {
  filtersJsonSchema,
  schemaTables,
  validators,
  type TablesInput,
} from "../src/runtime/validate/index.js";
import {
  APPS,
  TARGETS,
  captureAll,
  digest,
  main,
  numbers,
  traited,
  unpack,
  viaFacts,
  type Golden,
} from "./schema-tables-support.js";

const golden = (await Bun.file(
  new URL("./fixtures/schema-tables/filters-golden.json", import.meta.url),
).json()) as Golden;

/** Cases whose output differs from the base: bug 1 (defaults) and bug 3 (a hidden trait column). */
function changed(live: Record<string, unknown>, app: string): string[] {
  const base = unpack(golden, app, Object.keys(live));
  return Object.keys(live).filter((key) => digest(live[key]) !== base[key]);
}

function through(tables: object): TablesInput {
  return JSON.parse(JSON.stringify(tables)) as TablesInput;
}

test("equality: an app with no bug trigger prints what the base printed, in every case", () => {
  const live = captureAll().main ?? {};
  expect(Object.keys(live).length).toBeGreaterThan(1500);
  expect(changed(live, "main")).toEqual([]);
});

test("equality: through a JSON round trip of the facts, every app prints the same", () => {
  const direct = captureAll();
  const parsed = captureAll((app) => viaFacts(through(schemaTables(app as never))));
  for (const name of Object.keys(APPS)) expect(parsed[name]).toEqual(direct[name]);
});

test("equality: validators(app).filters(spec) is filtersJsonSchema on schemaTables(app)", () => {
  const direct = captureAll();
  const facts = captureAll((app) => viaFacts(schemaTables(app as never) as TablesInput));
  for (const name of Object.keys(APPS)) expect(facts[name]).toEqual(direct[name]);
});

test("bug 1 diff: only the bigint and numeric columns of the defaults app differ", () => {
  const live = captureAll().numbers ?? {};
  const differing = changed(live, "numbers");
  expect(differing.length).toBeGreaterThan(0);
  const fields = new Set(differing.map((key) => key.split(".").slice(0, 2).join(".")));
  expect([...fields].sort()).toEqual(["ledger.fee", "ledger.hits", "ledger.id", "ledger.total"]);
  // The base wrote these as text. They are numbers now.
  const id = live["ledger.id.eq.draft-2020-12"] as { properties: { id: unknown } };
  expect(id.properties.id).toEqual({
    anyOf: [
      { type: ["integer", "null"] },
      {
        type: "object",
        properties: { eq: { type: ["integer", "null"] } },
        additionalProperties: false,
        minProperties: 1,
      },
    ],
  });
  const fee = live["ledger.fee.lt.openapi-3.0"] as { properties: { fee: unknown } };
  expect(JSON.stringify(fee.properties.fee)).toContain('"type":"number"');
  // A text column next to them is unchanged.
  expect(JSON.stringify(live["ledger.label.eq.draft-07"])).toContain('"type":["string","null"]');
});

test("bug 3 diff: only the hidden trait column differs, and it is OKM1123 now", () => {
  const live = captureAll().traited ?? {};
  const differing = changed(live, "traited");
  expect(differing.length).toBeGreaterThan(0);
  for (const key of differing) {
    expect(key).toMatch(
      /^(jobs\.auditNote|tagged\.auditNote)\.|^(traitHidden|traitHiddenSort|traitRelation)\./,
    );
    expect(live[key]).toBe("error:OKM1123");
  }
  // A plain trait column and a column with a default are not touched by the fix.
  expect(live["traitPlain.draft-2020-12"]).not.toBeTypeOf("string");
  expect(live["traitRelationPlain.draft-2020-12"]).not.toBeTypeOf("string");
});

test("error parity: OKM1123, OKM1120, and OKM1203 are the same through both paths", () => {
  const tables = schemaTables(main);
  const shapes = validators(main);
  const cases: [string, unknown, string][] = [
    ["notes", { allow: { secret: ["eq"] } }, "OKM1123"],
    ["notes", { allow: { lookup: ["eq"] } }, "OKM1123"],
    ["notes", { sort: ["secret"] }, "OKM1123"],
    ["notes", { relations: { owner: ["secretNote"] } }, "OKM1123"],
    ["notes", { allow: { limit: ["eq"] } }, "OKM1120"],
    ["notes", { allow: { after: ["eq"] } }, "OKM1120"],
    ["notes", { allow: { sort: ["eq"] }, sort: ["rank"] }, "OKM1120"],
    ["notes", { allow: { title: ["nope"] } }, "OKM1120"],
    ["notes", { extra: 1 }, "OKM1120"],
    ["nope", {}, "OKM1120"],
  ];
  for (const [name, spec, code] of cases) {
    const direct = failure(() => filtersJsonSchema(tables, name, spec as never));
    expect(direct).toBeInstanceOf(OkmError);
    expect(direct?.code).toBe(code);
    if (name !== "nope") {
      const via = failure(() => shapes.notes.filters(spec as never));
      expect(via?.code).toBe(code);
      expect(via?.message).toBe(direct?.message);
    }
  }
  for (const target of ["draft-04", "", undefined]) {
    const direct = failure(() => filtersJsonSchema(tables, "notes", {}, { target } as never));
    expect(direct?.code).toBe("OKM1203");
    const via = failure(() => shapes.notes.filters({}).jsonSchema(target as never));
    // `jsonSchema()` with no target is the default, so only a named bad target throws.
    if (target !== undefined) expect(via?.code).toBe("OKM1203");
  }
  expect(filtersJsonSchema(tables, "notes", {})).toEqual(
    filtersJsonSchema(tables, "notes", {}, { target: "draft-2020-12" }),
  );
  expect(TARGETS.length).toBe(3);
});

function failure(run: () => unknown): OkmError | undefined {
  try {
    run();
  } catch (error) {
    return error as OkmError;
  }
  return undefined;
}

test("purity: no catalog read, a frozen result, and no field member in the JSON", () => {
  const fresh = schema({ casing: "snake", tables: [table("a", { id: t.id(), name: t.text() })] });
  let reads = 0;
  const descriptor = Object.getOwnPropertyDescriptor(fresh, "catalog");
  Object.defineProperty(fresh, "catalog", {
    configurable: true,
    get() {
      reads += 1;
      return descriptor?.get?.call(fresh);
    },
  });
  const tables = schemaTables(fresh);
  filtersJsonSchema(tables, "a", { allow: { name: ["eq"] }, sort: ["name"] });
  validators(fresh)
    .a.filters({ allow: { name: ["eq"] } })
    .jsonSchema();
  expect(reads).toBe(0);
  expect(schemaTables(fresh)).toBe(tables);

  const frozen = (value: unknown): boolean =>
    typeof value !== "object" ||
    value === null ||
    (Object.isFrozen(value) && Object.values(value).every(frozen));
  expect(frozen(tables)).toBe(true);
  expect(frozen(schemaTables(main))).toBe(true);

  const one = schemaTables(main).notes;
  expect(typeof one.field).toBe("function");
  expect(Object.hasOwn(one, "field")).toBe(false);
  const json = JSON.parse(JSON.stringify(one)) as Record<string, unknown>;
  expect("field" in json).toBe(false);
  expect(Object.keys(json).sort()).toEqual([
    "fields",
    "primaryKey",
    "relations",
    "search",
    "sqlName",
    "traits",
  ]);
  expect(JSON.parse(JSON.stringify(schemaTables(main)))).toEqual(
    JSON.parse(JSON.stringify(schemaTables(main))),
  );
});

test("a value schema() did not return is OKM1120", () => {
  expect(failure(() => schemaTables({ "~byName": {} } as never))?.code).toBe("OKM1120");
  expect(failure(() => schemaTables({ model: { x: {} }, "~byName": {} } as never))?.code).toBe(
    "OKM1120",
  );
});

test("sqlName honours the table and column overrides and the casing", () => {
  const tables = schemaTables(main);
  expect(tables.notes.sqlName).toBe("note_rows");
  expect(tables.owners.sqlName).toBe("owners");
  expect(tables.notes.fields.title.sqlName).toBe("headline");
  expect(tables.notes.fields.dueAt.sqlName).toBe("due_at");
  expect(tables.notes.fields.ownerId.sqlName).toBe("owner_id");

  const camel = schema({
    casing: "camel",
    tables: [table("user_tasks", { id: t.id(), due_at: t.text() })],
  });
  expect(schemaTables(camel).user_tasks.sqlName).toBe("userTasks");
  expect(schemaTables(camel).user_tasks.fields.due_at.sqlName).toBe("dueAt");

  const plain = schema({ tables: [table("tasks", { id: t.id(), dueAt: t.text() })] });
  expect(schemaTables(plain).tasks.fields.dueAt.sqlName).toBe("dueAt");
});

test("field() reads a SQL name back to the field", () => {
  const tasks = schemaTables(main).notes;
  expect(tasks.field("due_at")).toBe("dueAt");
  expect(tasks.field("headline")).toBe("title");
  expect(tasks.field("title")).toBeUndefined();
  expect(tasks.field("nope")).toBeUndefined();
  // Same answer on the second call, from the table's own cache.
  expect(tasks.field("owner_id")).toBe("ownerId");
  for (const [name, facts] of Object.entries(tasks.fields)) {
    expect(tasks.field(facts?.sqlName ?? "")).toBe(name);
  }
});

test("column facts: key, nullable, default, hidden, sensitive, json, and the printed type", () => {
  const { notes, owners } = schemaTables(main);
  expect(notes.primaryKey).toEqual(["id"]);
  expect(notes.fields.id).toMatchObject({ primaryKey: true, nullable: false, dataType: "uuid" });
  expect(notes.fields.title).toMatchObject({ primaryKey: false, nullable: false, json: false });
  expect(notes.fields.code).toMatchObject({ nullable: true, dataType: "varchar(12)" });
  expect(notes.fields.active.hasDefault).toBe(true);
  expect(notes.fields.rank.hasDefault).toBe(false);
  expect(notes.fields.meta).toMatchObject({ json: true, nullable: true, dataType: "jsonb" });
  expect(notes.fields.tags.dataType).toBe("text[]");
  expect(notes.fields.secret?.hidden).toBe(true);
  expect(notes.fields.lookup?.hidden).toBe("filter");
  expect(notes.fields.title.hidden).toBe(false);
  expect(notes.fields.token.sensitive).toBe(true);
  expect(notes.fields.dueAt.time).toBe("iso");
  expect(notes.fields.status.values).toEqual(["open", "done"]);
  expect(notes.relations).toEqual({ owner: "owners" });
  expect(owners.relations).toEqual({});
  const model = (main as unknown as { model: Record<string, { columns: { field: string }[] }> })
    .model;
  expect(Object.keys(notes.fields)).toEqual(
    model.notes?.columns.map((column) => column.field) ?? [],
  );
});

test("a trait column and its default are facts, and so is a number default", () => {
  const jobs = schemaTables(traited).jobs;
  expect(jobs.fields.createdAt.hasDefault).toBe(true);
  expect(jobs.fields.auditNote?.hidden).toBe(true);
  const ledger = schemaTables(numbers).ledger;
  expect(ledger.fields.id.as).toBe("number");
  expect(ledger.fields.total.as).toBe("number");
  expect(ledger.fields.label.as).toBeUndefined();
  expect(
    schemaTables(schema({ tables: [table("l", { id: t.bigint().primaryKey() })] })).l.fields.id.as,
  ).toBeUndefined();
});

test("search lists the tsvector columns a caller may search, and a vector reads vector(n)", () => {
  expect(schemaTables(main).notes.search).toEqual(["body"]);
  expect(schemaTables(main).owners.search).toEqual([]);
  expect(schemaTables(main).notes.fields.embedding.dataType).toBe("vector(3)");
  const vec = pgvector();
  const docs = table("docs", {
    id: t.id(),
    shown: t.tsvector(),
    closed: t.tsvector().hidden(),
    open: t.tsvector().hidden({ filterable: true }),
    embedding: vec.vector(1536),
    half: vec.halfvec(8).nullable(),
  });
  const app = schema({ tables: [docs], extensions: [vec] });
  const found = schemaTables(app).docs;
  expect(found.search).toEqual(["shown", "open"]);
  expect(found.fields.embedding.dataType).toBe("vector(1536)");
  expect(found.fields.half).toMatchObject({ dataType: "halfvec(8)", nullable: true });
});

test("a table whose SQL name differs from its key is keyed by the key", () => {
  const tables = schemaTables(main);
  expect(Object.keys(tables).sort()).toEqual(["notes", "owners"]);
  expect(tables.notes.sqlName).not.toBe("notes");
  expect(
    filtersJsonSchema(tables, "notes", { allow: { title: ["eq"] } }, { target: "draft-07" }),
  ).toEqual(
    validators(main)
      .notes.filters({ allow: { title: ["eq"] } })
      .jsonSchema("draft-07"),
  );
});
