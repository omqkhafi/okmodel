/**
 * A declared rename changes names and nothing else.
 *
 * The catalog here has every kind with every optional field set, and `Every` makes a field
 * added to a type later a type error until it is set here. Each test renames one name and
 * compares the result with the original, where only that name differs. Text that Postgres or
 * the planner keeps as stored (a function body, a trigger `when`, comments) names neither.
 */

import { expect, test } from "bun:test";

import { renameColumn, renameTable } from "../src/contracts/catalog/document.js";
import { identityKey, staticNamespace } from "../src/contracts/catalog/identity.js";
import { canonicalJson, type Json } from "../src/contracts/catalog/json.js";
import type {
  Catalog,
  CatalogObject,
  CompositeDefinition,
  DomainDefinition,
  ObjectIdentity,
  ObjectKind,
  RangeDefinition,
  TypeObject,
} from "../src/contracts/catalog/types.js";
import { schemaDeclarations } from "../src/dialects/pg/declarations.js";
import { schema, table as pgTable, t } from "../src/dialects/pg/index.js";
import { sequence } from "../src/dialects/pg/seq/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

/** `T` with every optional field required, at every depth. A tuple stays a tuple. */
type Every<T> = T extends object ? { readonly [Key in keyof T]-?: Every<T[Key]> } : T;

type Of<K extends ObjectKind> = Every<Extract<CatalogObject, { readonly kind: K }>>;

type TypeOf<D> = Every<Omit<TypeObject, "definition"> & { readonly definition: D }>;

type Names = {
  /** The table that a test renames. */
  readonly table: string;
  /** The column of that table that a test renames. */
  readonly column: string;
};

const BEFORE: Names = { table: "zz_table", column: "zz_column" };

const namespace = staticNamespace("public");

/** Every kind, every optional field, with the two names a test renames. */
function fixture({ table, column }: Names): readonly CatalogObject[] {
  const parent = { namespace, name: table };
  const tableId: ObjectIdentity = { kind: "table", namespace, name: table };
  const columnId: ObjectIdentity = { kind: "column", parent, name: column };
  const viewId: ObjectIdentity = { kind: "view", namespace, name: "seen" };
  const matviewId: ObjectIdentity = { kind: "materializedView", namespace, name: "kept" };
  const calls = { namespace, name: "touch", argTypes: ["text"] };
  const functionId: ObjectIdentity = { kind: "function", ...calls };
  const owned = <K extends ObjectKind>(kind: K, targets: readonly ObjectIdentity[]) => ({
    kind,
    owner: "managed" as const,
    comment: `about the ${kind}`,
    provenance: { origin: "file" as const, name: "schema", source: "schema.ts:1" },
    dependencies: targets.map((target) => ({ target })),
    uses: targets.map((target) => ({ target })),
  });
  const sql = `${column} > 0 and ${table}.${column} <> 1`;

  const objects = {
    table: {
      ...owned("table", []),
      identity: { kind: "table", namespace, name: table },
      definition: {
        partition: {
          method: "range",
          columns: [column],
          expression: `lower(${column})`,
          ownership: "managed",
          children: [
            {
              suffix: "one",
              bound: { kind: "range", from: "0", to: "9" },
              sub: {
                method: "list",
                columns: [column],
                expression: column,
                ownership: "managed",
                children: [],
                rule: {
                  every: "1 day",
                  from: "2026-01-01",
                  ahead: 1,
                  at: "UTC",
                  keepFor: "1 year",
                  keepThen: "drop",
                },
                count: 1,
              },
            },
          ],
          rule: {
            every: "1 day",
            from: "2026-01-01",
            ahead: 1,
            at: "UTC",
            keepFor: "1 year",
            keepThen: "drop",
          },
          count: 1,
        },
        rowSecurity: { enable: true, force: true },
        storage: { unlogged: true, fillfactor: 80, autovacuum: { autovacuum_enabled: "true" } },
      },
    } satisfies Of<"table">,
    column: {
      ...owned("column", [tableId]),
      identity: { kind: "column", parent, name: column },
      definition: {
        dataType: "bigint",
        nullable: false,
        defaultExpression: sql,
        identity: {
          always: true,
          start: "1",
          increment: "1",
          min: "1",
          max: "9",
          cache: "1",
          cycle: true,
        },
        series: {
          name: "ticket",
          as: "bigint",
          start: "1",
          increment: "1",
          counter: true,
          min: "1",
          max: "9",
          cache: "1",
          cycle: true,
          reset: { every: 1, unit: "day", from: "2026-01-01" },
          at: "UTC",
          by: column,
          byType: "date",
          scope: [{ name: column, type: "bigint" }],
          when: `${column} > 0`,
          moves: "renumber",
          comment: "about the series",
        },
        generated: { stored: true, expression: `${column} + 1` },
        collation: "C",
        unvalidatedNotNull: "present",
      },
    } satisfies Of<"column">,
    index: {
      ...owned("index", [tableId, columnId]),
      identity: { kind: "index", parent, name: "by_value" },
      definition: {
        columns: [column],
        unique: true,
        nameKey: "value",
        predicate: sql,
        expression: sql,
        method: "gist",
        include: [column],
        elements: [{ column, expression: sql, order: "desc", nulls: "first", opclass: "ops" }],
        storage: { fillfactor: "80" },
        nullsNotDistinct: true,
      },
    } satisfies Of<"index">,
    constraint: {
      ...owned("constraint", [tableId, columnId]),
      identity: { kind: "constraint", parent, name: "guard" },
      definition: {
        constraintKind: "foreignKey",
        columns: [column],
        nameKey: "value",
        deferrable: true,
        initially: "deferred",
        nullsNotDistinct: true,
        enforced: false,
        expression: sql,
        exclusion: [{ column, expression: sql, operator: "overlaps" }],
        withoutOverlaps: true,
        period: true,
        references: {
          parent,
          columns: [column],
          onDelete: "set null",
          onUpdate: "cascade",
          match: "full",
          onDeleteColumns: [column],
        },
      },
    } satisfies Of<"constraint">,
    sequence: {
      ...owned("sequence", []),
      identity: { kind: "sequence", namespace, name: "counter" },
      definition: {
        dataType: "bigint",
        start: "1",
        increment: "1",
        cycle: true,
        min: "1",
        max: "9",
        cache: "2",
        ownedBy: { table, column },
      },
    } satisfies Of<"sequence">,
    view: {
      ...owned("view", [tableId, columnId]),
      identity: { kind: "view", namespace, name: "seen" },
      definition: {
        columns: [{ name: "out", dataType: "bigint", comment: "about the output" }],
        query: `select ${column} as out from ${table}`,
        securityInvoker: true,
        securityBarrier: true,
        checkOption: "local",
      },
    } satisfies Of<"view">,
    materializedView: {
      ...owned("materializedView", [tableId, columnId]),
      identity: { kind: "materializedView", namespace, name: "kept" },
      definition: {
        columns: [{ name: "out", dataType: "bigint", comment: "about the output" }],
        query: `select ${column} as out from ${table}`,
        refresh: "concurrently",
        populate: "later",
        using: "heap",
        storage: [["fillfactor", "80"]],
        tablespace: "fast",
      },
    } satisfies Of<"materializedView">,
    type: {
      ...owned("type", []),
      identity: { kind: "type", namespace, name: "mood" },
      definition: { labels: ["calm"] },
    } satisfies TypeOf<{ readonly labels: readonly string[] }>,
    function: {
      ...owned("function", []),
      identity: { kind: "function", ...calls },
      definition: {
        arguments: [{ name: "value", type: "text", mode: "inout", default: "''" }],
        returns: "text",
        language: "sql",
        volatility: "stable",
        security: "definer",
        body: "select 1",
        bodyKeys: "select 2",
        fromRoles: true,
        searchPath: "public",
        parallel: "safe",
        ownedBy: "owner_role",
        atomic: true,
        routine: "procedure",
        commits: true,
        raises: [{ name: "gone", code: "P0001" }],
      },
    } satisfies Of<"function">,
    trigger: {
      ...owned("trigger", [tableId, columnId, functionId]),
      identity: { kind: "trigger", parent, name: "watch" },
      definition: {
        timing: "before",
        events: ["update"],
        level: "row",
        calls,
        updateOf: [column],
        when: "true",
        referencing: { old: "was", new: "now" },
      },
    } satisfies Of<"trigger">,
    eventTrigger: {
      ...owned("eventTrigger", [functionId]),
      identity: { kind: "eventTrigger", name: "audit" },
      definition: {
        event: "sql_drop",
        tags: ["DROP TABLE"],
        enabled: "always",
        calls,
        ownedBy: "owner_role",
      },
    } satisfies Of<"eventTrigger">,
    policy: {
      ...owned("policy", [tableId, functionId]),
      identity: { kind: "policy", parent, name: "mine" },
      definition: {
        command: "all",
        expression: sql,
        force: true,
        restrictive: true,
        roles: ["app"],
        unaddressed: true,
        reader: "reporting",
        roleKeys: ["app"],
        check: sql,
        checkOnly: true,
        disabled: true,
        calls: [calls],
      },
    } satisfies Of<"policy">,
    extension: {
      ...owned("extension", []),
      identity: { kind: "extension", name: "citext" },
      definition: { schema: "public", relocatable: true, version: "1.6" },
    } satisfies Of<"extension">,
    searchLanguage: {
      ...owned("searchLanguage", []),
      identity: { kind: "searchLanguage", namespace, name: "plain" },
      definition: { mapping: everyToken() },
    } satisfies Of<"searchLanguage">,
    role: {
      ...owned("role", []),
      identity: { kind: "role", name: "app" },
      definition: { login: true, inherit: true },
    } satisfies Of<"role">,
    grant: {
      ...owned("grant", [tableId]),
      identity: {
        kind: "grant",
        role: "app",
        object: { kind: "table", namespace, name: table },
        privilege: "select",
      },
      definition: {},
    } satisfies Of<"grant">,
    defaultPrivilege: {
      ...owned("defaultPrivilege", []),
      identity: {
        kind: "defaultPrivilege",
        forRole: "app",
        namespace,
        objectKind: "tables",
        grantee: "reader",
        privilege: "select",
      },
      definition: {},
    } satisfies Of<"defaultPrivilege">,
  } satisfies Record<ObjectKind, CatalogObject>;

  // The other shapes of a type, the sequence grant, and an index on a materialized view.
  const domain = {
    ...owned("type", []),
    identity: { kind: "type", namespace, name: "positive" },
    definition: { base: "bigint", check: "value > 0" },
  } satisfies TypeOf<DomainDefinition>;
  const composite = {
    ...owned("type", []),
    identity: { kind: "type", namespace, name: "pair" },
    definition: {
      fields: [{ name: "left", dataType: "text", nullable: true, comment: "about the field" }],
    },
  } satisfies TypeOf<CompositeDefinition>;
  const range = {
    ...owned("type", []),
    identity: { kind: "type", namespace, name: "span" },
    definition: { subtype: "text", subtypeDiff: "diff", collation: "C", multirange: "spans" },
  } satisfies TypeOf<RangeDefinition>;
  const sequenceGrant: CatalogObject = {
    ...owned("grant", [tableId]),
    identity: {
      kind: "grant",
      role: "app",
      object: { kind: "sequence", namespace, name: `${table}_${column}_seq` },
      privilege: "usage",
    },
    definition: {},
  };
  const viewIndex: CatalogObject = {
    ...objects.index,
    identity: { kind: "index", parent: { namespace, name: "kept" }, name: "kept_out" },
    dependencies: [{ target: matviewId }],
    definition: {
      ...objects.index.definition,
      columns: ["out"],
      include: ["out"],
      elements: [],
      predicate: "out > 0",
      expression: "out",
    },
  };
  const viewOnView: CatalogObject = {
    ...objects.view,
    identity: { kind: "view", namespace, name: "again" },
    dependencies: [{ target: viewId }],
    definition: { ...objects.view.definition, query: "select out from seen" },
  };
  return [
    ...Object.values(objects),
    domain,
    composite,
    range,
    sequenceGrant,
    viewIndex,
    viewOnView,
  ];
}

function everyToken(): Of<"searchLanguage">["definition"]["mapping"] {
  const simple = ["simple"];
  return {
    asciiword: simple,
    word: simple,
    numword: simple,
    asciihword: simple,
    hword: simple,
    numhword: simple,
    hword_asciipart: simple,
    hword_part: simple,
    hword_numpart: simple,
    email: simple,
    protocol: simple,
    url: simple,
    host: simple,
    url_path: simple,
    file: simple,
    sfloat: simple,
    float: simple,
    int: simple,
    uint: simple,
    version: simple,
    tag: simple,
    entity: simple,
  };
}

/** The fixture as a catalog. Object order does not matter to a rename. */
function catalogOf(names: Names): Catalog {
  return { version: 1, objects: fixture(names) };
}

function edges(list: CatalogObject["dependencies"]): readonly string[] {
  return list.map((edge) => canonicalJson(edge.target as unknown as Json)).sort();
}

/** Objects by identity, each with its edges sorted, as text a failure can be read from. */
function comparable(objects: readonly CatalogObject[]): Record<string, unknown> {
  return Object.fromEntries(
    objects.map((object) => [
      identityKey(object.identity),
      {
        ...object,
        dependencies: edges(object.dependencies),
        uses: edges(object.uses ?? []),
      },
    ]),
  );
}

test("a table rename changes the table name and nothing else", () => {
  const renamed = renameTable(catalogOf(BEFORE), {
    namespace,
    from: BEFORE.table,
    to: "yy_table",
  });
  const expected = fixture({ ...BEFORE, table: "yy_table" });
  expect(comparable(renamed.objects)).toEqual(comparable(expected));
});

test("a column rename changes the column name and nothing else", () => {
  const renamed = renameColumn(catalogOf(BEFORE), {
    parent: { namespace, name: BEFORE.table },
    from: BEFORE.column,
    to: "yy_column",
  });
  const expected = fixture({ ...BEFORE, column: "yy_column" });
  expect(comparable(renamed.objects)).toEqual(comparable(expected));
});

/** A table with a yearly series on `day`, and a table beside it with one column. */
function withSeries(names: {
  readonly orders?: string;
  readonly day?: string;
  readonly note?: string;
}) {
  const { orders = "orders", day = "day", note = "note" } = names;
  const from = <T>(name: string, was: string, held: T & { renamedFrom(name: string): T }): T =>
    name === was ? held : held.renamedFrom(was);
  return schema({
    tables: [
      pgTable(
        orders,
        {
          id: t.uuid().primaryKey(),
          [day]: from(day, "day", t.date()),
          num: sequence("ticket", { reset: "year" }).column({ resetBy: day }),
        },
        orders === "orders" ? {} : { renamedFrom: "orders" },
      ),
      pgTable("people", { id: t.uuid().primaryKey(), [note]: from(note, "note", t.text()) }),
    ],
  });
}

function planned(names: Parameters<typeof withSeries>[0]) {
  const after = withSeries(names);
  return planMigration({
    before: withSeries({}).catalog,
    after: after.catalog,
    renames: schemaDeclarations(after).renames,
    name: "rename",
  });
}

test("a rename that reaches no series leaves the series alone", () => {
  expect(planned({ note: "memo" }).steps.map((step) => step.sql)).toEqual([
    'alter table "public"."people" rename column "note" to "memo"',
  ]);
});

test.each([{ orders: "invoices" }, { day: "placed" }])(
  "a rename that changes a name a series is written with is refused: %o",
  (names) => {
    expect(() => planned(names)).toThrow("Series ticket is written with the names of orders.num");
  },
);
