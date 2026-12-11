/**
 * Catalog output for every Postgres column builder.
 */

import { uuidv7, uuidv4 } from "../src/runtime/ids/index.js";
import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/index.js";
import { staticNamespace, table, type Provenance } from "../src/contracts/internal.js";
import { catalog, catalogHash } from "../src/contracts/catalog/document.js";
import { compileColumn } from "../src/dialects/pg/compile.js";
import { sealGenerated } from "../src/dialects/pg/generated-print.js";
import { json } from "../src/dialects/pg/json.js";
import {
  schema,
  sql as sqlText,
  table as declareTable,
  t,
  type ColumnBuilder,
  type ColumnFlags,
} from "../src/dialects/pg/index.js";

const provenance: Provenance = { origin: "file", name: "db/tasks.ts" };
const namespace = staticNamespace("public");
const parent = { namespace, name: "tasks" };

const input = { parent, name: "value", provenance };

test("every builder compiles to a stable catalog column", () => {
  const cases: readonly (readonly [string, () => ColumnBuilder<unknown, ColumnFlags>, string])[] = [
    ["id", t.id as () => ColumnBuilder<unknown, ColumnFlags>, "uuid"],
    ["identity", t.identity as () => ColumnBuilder<unknown, ColumnFlags>, "bigint"],
    ["uuid", t.uuid as () => ColumnBuilder<unknown, ColumnFlags>, "uuid"],
    ["smallint", t.smallint as () => ColumnBuilder<unknown, ColumnFlags>, "smallint"],
    ["integer", t.integer as () => ColumnBuilder<unknown, ColumnFlags>, "integer"],
    ["bigint", t.bigint as () => ColumnBuilder<unknown, ColumnFlags>, "bigint"],
    ["numeric", t.numeric as () => ColumnBuilder<unknown, ColumnFlags>, "numeric"],
    ["real", t.real as () => ColumnBuilder<unknown, ColumnFlags>, "real"],
    ["double", t.double as () => ColumnBuilder<unknown, ColumnFlags>, "double precision"],
    ["text", t.text as () => ColumnBuilder<unknown, ColumnFlags>, "text"],
    ["varchar", (() => t.varchar(20)) as () => ColumnBuilder<unknown, ColumnFlags>, "varchar(20)"],
    ["char", (() => t.char(3)) as () => ColumnBuilder<unknown, ColumnFlags>, "char(3)"],
    ["citext", t.citext as () => ColumnBuilder<unknown, ColumnFlags>, "citext"],
    ["boolean", t.boolean as () => ColumnBuilder<unknown, ColumnFlags>, "boolean"],
    ["bytea", t.bytea as () => ColumnBuilder<unknown, ColumnFlags>, "bytea"],
    ["json", json as () => ColumnBuilder<unknown, ColumnFlags>, "json"],
    ["jsonb", t.jsonb as () => ColumnBuilder<unknown, ColumnFlags>, "jsonb"],
    ["timestamptz", t.timestamptz as () => ColumnBuilder<unknown, ColumnFlags>, "timestamptz"],
    ["timestamp", t.timestamp as () => ColumnBuilder<unknown, ColumnFlags>, "timestamp"],
    ["date", t.date as () => ColumnBuilder<unknown, ColumnFlags>, "date"],
    ["time", t.time as () => ColumnBuilder<unknown, ColumnFlags>, "time"],
    ["timetz", t.timetz as () => ColumnBuilder<unknown, ColumnFlags>, "timetz"],
    ["interval", t.interval as () => ColumnBuilder<unknown, ColumnFlags>, "interval"],
    ["tstzrange", t.tstzrange as () => ColumnBuilder<unknown, ColumnFlags>, "tstzrange"],
    ["daterange", t.daterange as () => ColumnBuilder<unknown, ColumnFlags>, "daterange"],
    ["int4range", t.int4range as () => ColumnBuilder<unknown, ColumnFlags>, "int4range"],
    ["int8range", t.int8range as () => ColumnBuilder<unknown, ColumnFlags>, "int8range"],
    ["numrange", t.numrange as () => ColumnBuilder<unknown, ColumnFlags>, "numrange"],
    ["inet", t.inet as () => ColumnBuilder<unknown, ColumnFlags>, "inet"],
    ["cidr", t.cidr as () => ColumnBuilder<unknown, ColumnFlags>, "cidr"],
    ["macaddr", t.macaddr as () => ColumnBuilder<unknown, ColumnFlags>, "macaddr"],
    ["macaddr8", t.macaddr8 as () => ColumnBuilder<unknown, ColumnFlags>, "macaddr8"],
    ["point", t.point as () => ColumnBuilder<unknown, ColumnFlags>, "point"],
    ["line", t.line as () => ColumnBuilder<unknown, ColumnFlags>, "line"],
    ["tsvector", t.tsvector as () => ColumnBuilder<unknown, ColumnFlags>, "tsvector"],
    ["ltree", t.ltree as () => ColumnBuilder<unknown, ColumnFlags>, "ltree"],
    [
      "enum",
      (() => t.enum("color", ["red", "blue"])) as () => ColumnBuilder<unknown, ColumnFlags>,
      "color",
    ],
    [
      "custom",
      (() =>
        t.custom<string>({
          sqlType: "widget",
          encode: (value) => value,
          decode: (wire) => wire,
        })) as () => ColumnBuilder<unknown, ColumnFlags>,
      "widget",
    ],
  ];

  expect(cases).toHaveLength(38);
  for (const [name, build, dataType] of cases) {
    const first = compileColumn(build(), input);
    const second = compileColumn(build(), input);
    expect(first.column, name).toEqual(second.column);
    expect(first.column.definition.dataType, name).toBe(dataType);
    expect(first.column.definition.nullable, name).toBe(false);
    expect(t).toHaveProperty(name === "enum" ? "enum" : name);
  }
});

test("t.domain compiles to the domain name and keeps the base codec", () => {
  const column = t.domain("email", t.text(), sqlText`((VALUE ~~ '%@%'::text))`);
  const compiled = compileColumn(column, input);
  expect(compiled.column.definition.dataType).toBe("email");
  expect(column.state.encode("a@b.c")).toBe(t.text().state.encode("a@b.c"));
  expect(column.state.decode("a@b.c")).toBe(t.text().state.decode("a@b.c"));
});

test("modifiers compile into defaults, checks, flags, and names", () => {
  const column = compileColumn(
    t
      .text()
      .nullable()
      .default("draft")
      .unique({ global: "shared" })
      .picklist(["draft", "active"])
      .renamedFrom("state")
      .sqlName("status")
      .comment("lifecycle")
      .guarded()
      .hidden(),
    input,
  );
  expect(column.column.identity.name).toBe("status");
  expect(column.column.definition).toEqual({
    dataType: "text",
    nullable: true,
    defaultExpression: "'draft'",
  });
  expect(column.check?.definition.expression).toBe("(status IN ('draft', 'active'))");
  expect(column.unique?.definition.constraintKind).toBe("unique");
  expect(column.uniqueReason).toBe("shared");
  expect(column.uniqueGlobal).toBe(true);
  expect(column.guarded).toBe(true);
  expect(column.hidden).toBe(true);
  expect(column.renamedFrom).toBe("state");
  expect(column.comment).toBe("lifecycle");
});

test("picklist check can be omitted, and arrays record rank", () => {
  const unchecked = compileColumn(t.varchar(20).picklist(["a", "b"], { check: false }), input);
  expect(unchecked.check).toBeUndefined();
  expect(
    compileColumn(t.text().picklist(["a"], { check: false }).array(), input).check,
  ).toBeUndefined();
  expect(
    compileColumn(t.text().picklist(["red", "blue"]).array(), input).check?.definition.expression,
  ).toBe("(value <@ ARRAY['red', 'blue']::text[])");
  expect(
    compileColumn(t.varchar(20).picklist(["red", "blue"]).array(), input).check?.definition
      .expression,
  ).toBe("(value <@ ARRAY['red', 'blue']::varchar(20)[])");
  expect(
    compileColumn(t.text().picklist(["red", "blue"]).array(), input).check?.definition.expression,
  ).toBe("(tags <@ ARRAY['red', 'blue']::text[])".replace("tags", input.name));
  expect(compileColumn(t.integer().array(), input).column.definition.dataType).toBe("integer[]");
  expect(compileColumn(t.text().array({ dims: 2 }), input).column.definition.dataType).toBe(
    "text[][]",
  );
});

test("keys, identity, generated, and extensions record the catalog fields", () => {
  expect(compileColumn(t.id(), input).column.definition.defaultExpression).toBe(
    "gen_random_uuid()",
  );
  expect(
    compileColumn(t.id({ default: uuidv7 }), input).column.definition.defaultExpression,
  ).toBeUndefined();
  expect(
    compileColumn(t.id({ default: uuidv4 }), input).column.definition.defaultExpression,
  ).toBeUndefined();
  expect(
    compileColumn(t.id().default(sqlText`uuidv7()`), input).column.definition.defaultExpression,
  ).toBe("uuidv7()");
  expect(compileColumn(t.id({ supplied: true }), input).column.definition.defaultExpression).toBe(
    undefined,
  );
  expect(compileColumn(t.text().primaryKey(), input).column.definition.nullable).toBe(false);
  const generated = compileColumn(t.identity(), input);
  expect(generated.column.definition.identity).toEqual({ always: true });
  expect(generated.column.definition.defaultExpression).toBeUndefined();
  const built = schema({
    tables: [declareTable("stats", { total: t.integer().generated(() => sqlText`1`) })],
  });
  sealGenerated(built.catalog);
  const expression = built.catalog.objects.find((object) => object.kind === "column");
  if (expression?.kind !== "column") throw new Error("expected a column");
  expect(expression.definition.generated).toEqual({ stored: true, expression: "1" });
  const citextColumn = compileColumn(t.citext(), input);
  expect(citextColumn.column.dependencies).toContainEqual({
    target: { kind: "extension", name: "citext" },
  });
  const tree = compileColumn(t.ltree(), input);
  expect(tree.column.dependencies).toContainEqual({
    target: { kind: "extension", name: "ltree" },
  });
  const enumerated = compileColumn(t.enum("color", ["red"]), input);
  expect(enumerated.column.dependencies).toContainEqual({
    target: { kind: "type", namespace, name: "color" },
  });
});

test("a plain column hashes the same catalog twice", () => {
  const tasks = table({ namespace, name: "tasks", provenance });
  const build = () =>
    catalog([
      tasks,
      compileColumn(t.text().default(sqlText`''`), { ...input, name: "title" }).column,
    ]);
  expect(catalogHash(build())).toBe(catalogHash(build()));
});

test("an extension dependency is recorded and is not ordered without the extension", () => {
  const tasks = table({ namespace, name: "tasks", provenance });
  const column = compileColumn(t.citext(), input).column;
  expect(() => catalog([tasks, column])).toThrow(OkmError);
  try {
    catalog([tasks, column]);
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    if (error instanceof OkmError) {
      expect(error.code).toBe("OKM1020");
    }
  }
});

test("OKM1060 rejects an invalid column definition", () => {
  expect(codeOf(() => t.varchar(0))).toBe("OKM1060");
  expect(codeOf(() => t.numeric(0))).toBe("OKM1060");
  expect(codeOf(() => t.numeric(2, 3))).toBe("OKM1060");
  expect(codeOf(() => t.timestamptz({ precision: 7 }))).toBe("OKM1060");
  expect(codeOf(() => t.text().array({ dims: 0 }))).toBe("OKM1060");
  expect(codeOf(() => t.interval("decade"))).toBe("OKM1060");
  expect(codeOf(() => t.enum("color", []))).toBe("OKM1060");
  expect(codeOf(() => t.enum("color", ["red", "red"]))).toBe("OKM1060");
  expect(codeOf(() => t.text().picklist([]))).toBe("OKM1060");
  expect(codeOf(() => t.text().picklist(["a", "a"]))).toBe("OKM1060");
});

test("builders allocate when called", () => {
  expect(t.text()).not.toBe(t.text());
});

function codeOf(run: () => void): string {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return error.code;
    throw error;
  }
  throw new Error("expected OkmError");
}
