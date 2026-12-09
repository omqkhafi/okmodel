/**
 * Planning against Postgres: introspection, scratch-database expressions,
 * and applying a plan until the catalog matches.
 */

import { uuidv7, uuidv4 } from "../src/runtime/ids/index.js";
import { expect } from "bun:test";
import type { Sql } from "postgres";

import { catalog } from "../src/contracts/catalog/build.js";
import { catalogHash, serializeCatalog } from "../src/contracts/catalog/document.js";
import { staticNamespace } from "../src/contracts/catalog/identity.js";
import { enumType } from "../src/contracts/catalog/enum-type.js";
import { column, constraint, index, sequence, table } from "../src/contracts/catalog/object.js";
import type { Catalog, CatalogObject, Provenance } from "../src/contracts/catalog/types.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import {
  introspectSchema,
  reprintCheck,
  reprintDomainCheck,
  type CatalogQuery,
} from "../src/dialects/pg/introspect.js";
import { schema, sql as sqlText, table as defineTable, t } from "../src/dialects/pg/index.js";
import { schemaDeclarations } from "../src/dialects/pg/declarations.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { catalogsEqual } from "../src/tooling/migrate/equal.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { parseReplace } from "../src/tooling/migrate/values.js";

const provenance: Provenance = { origin: "file", name: "database" };
const namespace = staticNamespace("public");
const gate = await loadPostgresGate();

postgresTest(
  gate,
  "scratch comparison reprints one expression and rejects another",
  async () => {
    await withPostgresSchema(async (sql) => {
      const runner = queryOf(sql);
      const left = await reprintCheck(runner, "id > 0");
      const right = await reprintCheck(runner, "((id > 0))");
      const other = await reprintCheck(runner, "id > 1");
      expect(left).toBe(right);
      expect(left).not.toBe(other);
      const onText = await reprintCheck(runner, "(status IN ('a', 'b'))", [
        { name: "status", dataType: "text" },
      ]);
      const onVarchar = await reprintCheck(runner, "(status IN ('a', 'b'))", [
        { name: "status", dataType: "varchar(20)" },
      ]);
      expect(onText).toContain("ARRAY");
      expect(onVarchar).toContain("character varying");
      expect(onText).not.toBe(onVarchar);
      const columns = [{ name: "status", dataType: "varchar(20)" }];
      expect(await reprintCheck(runner, onVarchar, columns)).toBe(onVarchar);
      const domain = await reprintDomainCheck(
        runner,
        "character varying(20)",
        "VALUE IN ('a', 'b')",
      );
      expect(await reprintDomainCheck(runner, "character varying(20)", domain)).toBe(domain);
      const folded = await reprintCheck(
        runner,
        "case when id > 0 then title = 'a' else title = 'b' end",
      );
      expect(folded).not.toMatch(/[\n\r\t]/);
      expect(await reprintCheck(runner, folded)).toBe(folded);
    });
  },
  30_000,
);

postgresTest(
  gate,
  "introspection drops partition children and inherited indexes",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await sql.unsafe(
        `create table ${q(schemaName)}.parent (id integer primary key) partition by range (id)`,
      );
      await sql.unsafe(
        `create table ${q(schemaName)}.child partition of ${q(schemaName)}.parent for values from (1) to (10)`,
      );
      await sql.unsafe(`create index parent_id_idx on ${q(schemaName)}.parent (id)`);
      const found = await introspectSchema(queryOf(sql), schemaName, "public");
      const names = found.objects
        .filter((object) => object.kind === "table")
        .map((object) => object.identity.name);
      expect(names).toEqual(["parent"]);
      const parent = found.objects.find((object) => object.kind === "table");
      expect(parent?.kind === "table" ? parent.definition.partition?.children?.length : 0).toBe(1);
      const indexes = found.objects.filter((object) => object.kind === "index");
      expect(indexes.map((object) => object.identity.name)).toEqual(["parent_id_idx"]);
      const keys = found.objects.filter(
        (object) =>
          object.kind === "constraint" && object.definition.constraintKind === "primaryKey",
      );
      expect(keys).toHaveLength(1);
    });
  },
  30_000,
);

postgresTest(
  gate,
  "a declared rename round-trips without recreating the check",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const before = schema({
        tables: [
          defineTable(
            "tasks",
            { id: t.identity(), email: t.text() },
            { checks: { present: (columns) => sqlText`${columns.email} <> ''` } },
          ),
        ],
      });
      const after = schema({
        tables: [
          defineTable(
            "tasks",
            { id: t.identity(), contact: t.text().renamedFrom("email") },
            { checks: { present: (columns) => sqlText`${columns.contact} <> ''` } },
          ),
        ],
      });
      await apply(sql, renderCatalog(before.catalog, schemaName));
      const plan = planMigration({
        before: before.catalog,
        after: after.catalog,
        renames: schemaDeclarations(after).renames,
        schema: schemaName,
        name: "rename",
      });
      expect(plan.steps.some((step) => step.sql.includes("drop constraint"))).toBe(false);
      await apply(
        sql,
        plan.steps.map((step) => step.sql),
      );
      const found = await introspectSchema(queryOf(sql), schemaName, "public");
      const columns = found.objects
        .filter((object) => object.kind === "column")
        .map((object) => object.identity.name);
      expect(columns).toContain("contact");
      expect(columns).not.toContain("email");
      const check = found.objects.find(
        (object) => object.kind === "constraint" && object.definition.constraintKind === "check",
      );
      expect(check?.kind === "constraint" ? check.definition.expression : "").toContain("contact");
    });
  },
  30_000,
);

postgresTest(
  gate,
  "primary key create, add, change, and drop match the catalog hash",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const ref = `${schemaName}_k`;
      await sql.unsafe(`create schema ${q(ref)}`);
      try {
        await roundTrip(sql, schemaName, ref, "create-natural-key", undefined, skus());
        await roundTrip(sql, schemaName, ref, "add-key", openItems(), keyedItems());
        await roundTrip(sql, schemaName, ref, "change-key", keyedItems(), compositeItems());
        await roundTrip(sql, schemaName, ref, "drop-key", keyedItems(), openItems());
        await roundTrip(sql, schemaName, ref, "create-uuidv4", undefined, uuidv4Sessions());
        await roundTrip(sql, schemaName, ref, "create-bare-id", undefined, bareIdSessions());
        const version = await sql<
          { v: string }[]
        >`select current_setting('server_version_num') as v`;
        const major = Math.floor(Number(version[0]?.v ?? "0") / 10_000);
        if (major >= 18) {
          await roundTrip(sql, schemaName, ref, "create-uuidv7", undefined, uuidSessions());
        }
      } finally {
        await sql.unsafe(`drop schema if exists ${q(ref)} cascade`);
      }
    });
  },
  90_000,
);

postgresTest(
  gate,
  "identity create, add, drop table, and drop identity match the catalog hash",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const ref = `${schemaName}_i`;
      await sql.unsafe(`create schema ${q(ref)}`);
      try {
        await roundTrip(sql, schemaName, ref, "create-identity-table", undefined, authors());
        await roundTrip(sql, schemaName, ref, "add-identity-column", books(), booksWithIdentity());
        await roundTrip(sql, schemaName, ref, "drop-identity-table", authors(), undefined);
        await roundTrip(sql, schemaName, ref, "drop-identity", authors(), authorsPlain());
      } finally {
        await sql.unsafe(`drop schema if exists ${q(ref)} cascade`);
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "random catalogs and a type change reach the target introspection",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const other = `${schemaName}_b`;
      await sql.unsafe(`create schema ${q(other)}`);
      try {
        for (let seed = 1; seed <= 12; seed += 1) {
          const authoredA = catalog(baseObjects());
          const authoredB = catalog(mutate(baseObjects(), seed));
          await apply(sql, renderCatalog(authoredA, schemaName));
          await apply(sql, renderCatalog(authoredB, other));
          const liveA = await introspectSchema(queryOf(sql), schemaName, "public");
          const liveB = await introspectSchema(queryOf(sql), other, "public");
          const plan = planMigration({
            before: liveA,
            after: liveB,
            schema: schemaName,
            name: `seed-${seed}`,
          });
          expect(
            plan.steps
              .map((step) => step.sql)
              .join("\n")
              .toLowerCase(),
          ).not.toContain("cascade");
          if (seed === 2) {
            const text = plan.steps.map((step) => step.sql).join("\n");
            expect(text).toContain("drop index");
            expect(text).toContain("create index");
          }
          await apply(
            sql,
            plan.steps.map((step) => step.sql),
          );
          const reached = await introspectSchema(queryOf(sql), schemaName, "public");
          expect(catalogsEqual(reached, liveB), serializeCatalog(reached)).toBe(true);
          await sql.unsafe(`drop schema ${q(schemaName)} cascade`);
          await sql.unsafe(`create schema ${q(schemaName)}`);
          await sql.unsafe(`drop schema ${q(other)} cascade`);
          await sql.unsafe(`create schema ${q(other)}`);
        }
      } finally {
        await sql.unsafe(`drop schema if exists ${q(other)} cascade`);
      }
    });
  },
  90_000,
);

postgresTest(
  gate,
  "enum create, add, remove, and many-to-one keep the table readable",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const created = colored(["red", "blue"]);
      await apply(sql, renderCatalog(created.catalog, schemaName));
      const found = await introspectSchema(queryOf(sql), schemaName, "public");
      const labels = enumLabels(found);
      expect(labels).toEqual(["red", "blue"]);
      const status = found.objects.find(
        (object) => object.kind === "column" && object.identity.name === "status",
      );
      expect(
        status?.dependencies.some(
          (edge) => edge.target.kind === "type" && edge.target.name === "color",
        ),
      ).toBe(true);
      await sql.unsafe(`drop table ${q(schemaName)}.tasks`);
      await sql.unsafe(`drop type ${q(schemaName)}.color`);
      await apply(sql, renderCatalog(found, schemaName));
      const round = await introspectSchema(queryOf(sql), schemaName, "public");
      expect(catalogsEqual(found, round)).toBe(true);
      await sql.unsafe(`insert into ${q(schemaName)}.tasks (id, status) values (1, 'red')`);

      const added = colored(["red", "green", "blue"]);
      const addPlan = planMigration({
        before: created.catalog,
        after: added.catalog,
        schema: schemaName,
        name: "add",
      });
      expect(addPlan.steps.some((step) => step.transactional === false)).toBe(true);
      await applyReadable(
        sql,
        schemaName,
        addPlan.steps.map((step) => step.sql),
      );
      await sql.unsafe(`insert into ${q(schemaName)}.tasks (id, status) values (2, 'green')`);
      expect(enumLabels(await introspectSchema(queryOf(sql), schemaName, "public"))).toEqual([
        "red",
        "green",
        "blue",
      ]);

      const removed = colored(["red", "green"]);
      const removePlan = planMigration({
        before: added.catalog,
        after: removed.catalog,
        replacements: [parseReplace("tasks.status.blue=red")],
        schema: schemaName,
        name: "remove",
      });
      let sawContract = false;
      for (const step of removePlan.steps) {
        if (!sawContract && step.class === "contract" && step.action === "backfill") {
          await sql.unsafe(`insert into ${q(schemaName)}.tasks (id, status) values (3, 'blue')`);
          await sql.unsafe(`select status::text from ${q(schemaName)}.tasks`);
          sawContract = true;
        }
        await runPlanStatement(sql, step.sql);
        await sql.unsafe(`select status::text from ${q(schemaName)}.tasks`);
      }
      expect(sawContract).toBe(true);
      const left = await sql.unsafe(
        `select status::text as status from ${q(schemaName)}.tasks order by id`,
      );
      expect(left.map((row) => String(row.status))).toEqual(["red", "green", "red"]);
      expect(enumLabels(await introspectSchema(queryOf(sql), schemaName, "public"))).toEqual([
        "red",
        "green",
      ]);

      await sql.unsafe(`drop table ${q(schemaName)}.tasks`);
      await sql.unsafe(`drop type ${q(schemaName)}.color`);
      const shared = schema({
        tables: [
          defineTable("tasks", {
            id: t.integer().primaryKey(),
            status: t.enum("color", ["red", "blue", "green"]),
            shade: t.enum("color", ["red", "blue", "green"]),
          }),
        ],
      });
      const narrowed = schema({
        tables: [
          defineTable("tasks", {
            id: t.integer().primaryKey(),
            status: t.enum("color", ["red"]),
            shade: t.enum("color", ["red"]),
          }),
        ],
      });
      await apply(sql, renderCatalog(shared.catalog, schemaName));
      await sql.unsafe(
        `insert into ${q(schemaName)}.tasks (id, status, shade) values (1, 'blue', 'green'), (2, 'green', 'blue')`,
      );
      const many = planMigration({
        before: shared.catalog,
        after: narrowed.catalog,
        replacements: [
          parseReplace("tasks.status.blue=red"),
          parseReplace("tasks.status.green=red"),
          parseReplace("tasks.shade.blue=red"),
          parseReplace("tasks.shade.green=red"),
        ],
        schema: schemaName,
        name: "many",
      });
      await applyReadable(
        sql,
        schemaName,
        many.steps.map((step) => step.sql),
      );
      const rows = await sql.unsafe(
        `select status::text as status, shade::text as shade from ${q(schemaName)}.tasks order by id`,
      );
      expect(rows.map((row) => `${String(row.status)}:${String(row.shade)}`)).toEqual([
        "red:red",
        "red:red",
      ]);

      const bare = schema({ tables: [defineTable("tasks", { id: t.integer() })] });
      const drop = planMigration({
        before: narrowed.catalog,
        after: bare.catalog,
        schema: schemaName,
        name: "drop",
      });
      const dropSql = drop.steps.map((step) => step.sql);
      expect(dropSql.findIndex((statement) => statement.includes("drop column"))).toBeLessThan(
        dropSql.findIndex((statement) => statement.startsWith("drop type")),
      );
      await applyReadable(sql, schemaName, dropSql);
      const gone = await introspectSchema(queryOf(sql), schemaName, "public");
      expect(gone.objects.some((object) => object.kind === "type")).toBe(false);
    });
  },
  60_000,
);

function colored(labels: readonly string[]) {
  return schema({
    tables: [
      defineTable("tasks", { id: t.integer().primaryKey(), status: t.enum("color", labels) }),
    ],
  });
}

function enumLabels(source: {
  readonly objects: readonly { readonly kind: string; readonly definition: unknown }[];
}): string[] {
  const object = source.objects.find((item) => item.kind === "type");
  if (object === undefined || !("labels" in (object.definition as object))) return [];
  const labels = (object.definition as { readonly labels?: unknown }).labels;
  return Array.isArray(labels)
    ? labels.filter((label): label is string => typeof label === "string")
    : [];
}

async function applyReadable(
  sql: Sql,
  schemaName: string,
  statements: readonly string[],
): Promise<void> {
  for (const statement of statements) {
    await runPlanStatement(sql, statement);
    await sql.unsafe(`select * from ${q(schemaName)}.tasks`);
  }
}

/**
 * Applies one planned change and checks the introspected catalog hash.
 *
 * The target hash is an introspection of {@link renderCatalog}, which already
 * folds an identity sequence into the column. The plan has to reach that
 * same catalog without a second sequence statement.
 *
 * @param sql - Connection
 * @param schemaName - Schema the plan is applied to
 * @param ref - Schema used only to render the expected catalog
 * @param name - Plan name, also the failure label
 * @param before - Catalog to install first. Empty when omitted
 * @param after - Catalog the plan must reach. Empty when omitted
 */
async function roundTrip(
  sql: Sql,
  schemaName: string,
  ref: string,
  name: string,
  before: Catalog | undefined,
  after: Catalog | undefined,
): Promise<void> {
  await resetSchema(sql, schemaName);
  const starting =
    before === undefined
      ? await introspectSchema(queryOf(sql), schemaName, "public")
      : await materialise(sql, schemaName, before);
  const expected =
    after === undefined ? await emptyCatalog(sql, ref) : await materialise(sql, ref, after);
  const plan = planMigration({ before: starting, after: expected, schema: schemaName, name });
  const text = plan.steps.map((step) => step.sql).join("\n");
  try {
    await apply(
      sql,
      plan.steps.map((step) => step.sql),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${name} failed to apply:\n${text}\n${message}`);
  }
  const reached = await introspectSchema(queryOf(sql), schemaName, "public");
  const reachedHash = catalogHash(reached);
  const expectedHash = catalogHash(expected);
  if (reachedHash !== expectedHash) {
    throw new Error(
      `${name} catalog hash ${reachedHash} !== ${expectedHash}\n${text}\n${serializeCatalog(reached)}`,
    );
  }
}

async function materialise(sql: Sql, schemaName: string, source: Catalog): Promise<Catalog> {
  await resetSchema(sql, schemaName);
  await apply(sql, renderCatalog(source, schemaName));
  return introspectSchema(queryOf(sql), schemaName, "public");
}

async function emptyCatalog(sql: Sql, schemaName: string): Promise<Catalog> {
  await resetSchema(sql, schemaName);
  return introspectSchema(queryOf(sql), schemaName, "public");
}

async function resetSchema(sql: Sql, schemaName: string): Promise<void> {
  await sql.unsafe(`drop schema if exists ${q(schemaName)} cascade`);
  await sql.unsafe(`create schema ${q(schemaName)}`);
}

function authors(): Catalog {
  return schema({
    tables: [defineTable("authors", { id: t.identity(), name: t.text() })],
  }).catalog;
}

function authorsPlain(): Catalog {
  return schema({
    tables: [defineTable("authors", { id: t.bigint(), name: t.text() })],
  }).catalog;
}

function books(): Catalog {
  return schema({ tables: [defineTable("books", { title: t.text() })] }).catalog;
}

function booksWithIdentity(): Catalog {
  return schema({
    tables: [defineTable("books", { title: t.text(), id: t.identity() })],
  }).catalog;
}

function skus(): Catalog {
  return schema({
    tables: [defineTable("skus", { code: t.text().primaryKey(), name: t.text() })],
  }).catalog;
}

function openItems(): Catalog {
  return schema({
    tables: [defineTable("items", { id: t.integer(), region: t.text() })],
  }).catalog;
}

function keyedItems(): Catalog {
  return schema({
    tables: [defineTable("items", { id: t.integer().primaryKey(), region: t.text() })],
  }).catalog;
}

function compositeItems(): Catalog {
  return schema({
    tables: [
      defineTable("items", { id: t.integer(), region: t.text() }, { primaryKey: ["id", "region"] }),
    ],
  }).catalog;
}

function uuidv4Sessions(): Catalog {
  return schema({
    requires: { postgres: ">=15" },
    tables: [defineTable("sessions", { id: t.id({ default: uuidv4 }) })],
  }).catalog;
}

function bareIdSessions(): Catalog {
  return schema({
    tables: [defineTable("sessions", { id: t.id() })],
  }).catalog;
}

function uuidSessions(): Catalog {
  return schema({
    requires: { postgres: ">=18" },
    tables: [defineTable("sessions", { id: t.id({ default: uuidv7 }) })],
  }).catalog;
}

function baseObjects(): CatalogObject[] {
  const users = { namespace, name: "users" };
  const tasks = { namespace, name: "tasks" };
  return [
    table({ namespace, name: "users", provenance }),
    ...identityPieces(users, "id"),
    column({ parent: users, name: "email", dataType: "text", nullable: false, provenance }),
    constraint({ parent: users, constraintKind: "primaryKey", columns: ["id"], provenance }),
    constraint({
      parent: users,
      constraintKind: "unique",
      columns: ["email"],
      nameKey: "email",
      provenance,
    }),
    table({ namespace, name: "tasks", provenance }),
    column({ parent: tasks, name: "id", dataType: "integer", nullable: false, provenance }),
    column({ parent: tasks, name: "owner_id", dataType: "bigint", nullable: false, provenance }),
    column({ parent: tasks, name: "title", dataType: "text", nullable: true, provenance }),
    enumType({ namespace, name: "color", labels: ["red", "blue"], provenance }),
    column({
      parent: tasks,
      name: "color",
      dataType: "color",
      nullable: false,
      provenance,
      dependencies: [{ kind: "type", namespace, name: "color" }],
    }),
    constraint({ parent: tasks, constraintKind: "primaryKey", columns: ["id"], provenance }),
    constraint({
      parent: tasks,
      constraintKind: "foreignKey",
      columns: ["owner_id"],
      nameKey: "owner",
      references: { parent: users, columns: ["id"] },
      provenance,
    }),
    index({ parent: tasks, columns: ["title"], nameKey: "title", provenance }),
    table({ namespace, name: "notes", provenance }),
    column({
      parent: { namespace, name: "notes" },
      name: "body",
      dataType: "text",
      nullable: false,
      provenance,
    }),
    constraint({
      parent: tasks,
      constraintKind: "check",
      columns: ["id"],
      nameKey: "id",
      expression: "(id > (0))",
      provenance,
    }),
  ];
}

function identityPieces(
  parent: { readonly namespace: typeof namespace; readonly name: string },
  name: string,
): CatalogObject[] {
  const seq = sequence({
    namespace,
    name: `${parent.name}_${name}_seq`,
    provenance,
    dependencies: [{ kind: "table", namespace, name: parent.name }],
  });
  return [
    seq,
    column({
      parent,
      name,
      dataType: "bigint",
      nullable: false,
      provenance,
      identity: { always: true },
      dependencies: [seq.identity],
    }),
  ];
}

function mutate(objects: CatalogObject[], seed: number): CatalogObject[] {
  const next = objects.map((object) => object);
  const tasks = { namespace, name: "tasks" };
  if (seed === 9) {
    return next.map((object) => {
      if (
        object.kind === "constraint" &&
        object.definition.constraintKind === "primaryKey" &&
        object.identity.parent.name === "tasks"
      ) {
        return constraint({
          parent: tasks,
          constraintKind: "primaryKey",
          columns: ["id", "owner_id"],
          provenance,
        });
      }
      return object;
    });
  }
  if (seed === 10) {
    return next.filter(
      (object) =>
        !(
          object.kind === "constraint" &&
          object.definition.constraintKind === "primaryKey" &&
          object.identity.parent.name === "tasks"
        ),
    );
  }
  if (seed === 11) {
    const skusParent = { namespace, name: "skus" };
    next.push(table({ namespace, name: "skus", provenance }));
    next.push(
      column({ parent: skusParent, name: "code", dataType: "text", nullable: false, provenance }),
    );
    next.push(
      constraint({
        parent: skusParent,
        constraintKind: "primaryKey",
        columns: ["code"],
        provenance,
      }),
    );
    return next;
  }
  if (seed === 12) {
    next.push(
      constraint({
        parent: { namespace, name: "notes" },
        constraintKind: "primaryKey",
        columns: ["body"],
        provenance,
      }),
    );
    return next;
  }
  if (seed === 6) {
    return next.flatMap((object) => {
      if (object.kind === "sequence" && object.identity.name === "users_id_seq") return [];
      if (
        object.kind === "column" &&
        object.identity.parent.name === "users" &&
        object.identity.name === "id"
      ) {
        return [
          column({
            parent: { namespace, name: "users" },
            name: "id",
            dataType: "bigint",
            nullable: false,
            provenance,
          }),
        ];
      }
      return [object];
    });
  }
  if (seed === 7) {
    next.push(...identityPieces(tasks, "rank"));
    return next;
  }
  if (seed % 5 === 1) {
    next.push(
      column({ parent: tasks, name: "note", dataType: "text", nullable: true, provenance }),
    );
    return next.map((object) => {
      if (object.kind === "type" && object.identity.name === "color") {
        return enumType({
          namespace,
          name: "color",
          labels: ["red", "blue", "green"],
          provenance,
        });
      }
      return object;
    });
  } else if (seed % 5 === 2) {
    return next.map((object) => {
      if (object.kind === "column" && object.identity.name === "title") {
        return column({
          parent: tasks,
          name: "title",
          dataType: "character varying(40)",
          nullable: true,
          provenance,
        });
      }
      return object;
    });
  } else if (seed % 5 === 3) {
    next.push(index({ parent: tasks, columns: ["owner_id"], nameKey: "owner", provenance }));
  } else if (seed % 5 === 4) {
    return next.filter(
      (object) => !(object.kind === "constraint" && object.definition.constraintKind === "check"),
    );
  } else {
    const labels = { namespace, name: "labels" };
    next.push(table({ namespace, name: "labels", provenance }));
    next.push(...identityPieces(labels, "id"));
    next.push(
      constraint({
        parent: { namespace, name: "labels" },
        constraintKind: "primaryKey",
        columns: ["id"],
        provenance,
      }),
    );
  }
  return next;
}

function queryOf(sql: Sql): CatalogQuery {
  return {
    async query(text, params) {
      const rows = await sql.unsafe(text, params === undefined ? undefined : [...params]);
      return rows.map((row) => {
        const copy: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) copy[key] = value;
        return copy;
      });
    },
  };
}

async function apply(sql: Sql, statements: readonly string[]): Promise<void> {
  for (const statement of statements) {
    await runPlanStatement(sql, statement);
  }
}

/**
 * Runs one planned statement.
 *
 * A backfill `UPDATE` takes `$1` and `$2`. Null bounds are the whole key
 * range, which is the single pass these round trips apply by hand.
 */
async function runPlanStatement(sql: Sql, statement: string): Promise<void> {
  if (statement.includes("$1")) await sql.unsafe(statement, [null, null]);
  else await sql.unsafe(statement);
}

function q(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}
