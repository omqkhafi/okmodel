/**
 * Function and trigger declarations, and the plan that applies them.
 *
 * Postgres execution is in `routines-pg.test.ts`.
 */

import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { catalog } from "../src/contracts/catalog/build.js";
import { OkmError } from "../src/contracts/error.js";
import { schemaDeclarations } from "../src/dialects/pg/declarations.js";
import { fn, trigger, triggerType, type RoutineType } from "../src/dialects/pg/fn/index.js";
import { schema, table, t, sql as sqlText } from "../src/dialects/pg/index.js";
import { timestamps } from "../src/runtime/traits/index.js";
import { repoRoot } from "../scripts/root.js";
import { run } from "../src/tooling/migrate/commands.js";
import { formatTriggers } from "../src/tooling/migrate/doctor.js";
import { formatPlan, parsePlan, planMigration } from "../src/tooling/migrate/plan.js";

const tasks = table("tasks", { id: t.text().primaryKey(), title: t.text() });

test("plpgsql without dependsOn is OKM1824 and security definer without search_path is OKM1823", () => {
  const missing = capture(() =>
    fn("touch", {
      returns: triggerType,
      language: "plpgsql",
      body: sqlText`begin return new; end`,
    }),
  );
  expect(missing.code).toBe("OKM1824");
  const empty = fn("touch", {
    returns: triggerType,
    language: "plpgsql",
    body: sqlText`begin return new; end`,
    dependsOn: [],
  });
  expect(empty.argTypes).toEqual([]);
  const definer = capture(() =>
    fn("read", {
      returns: t.integer(),
      language: "sql",
      security: "definer",
      body: sqlText`begin atomic select 1; end`,
    }),
  );
  expect(definer.code).toBe("OKM1823");
});

test("a when that names OLD and NEW tracks those columns (B-46)", () => {
  const touch = fn("touch", {
    returns: triggerType,
    language: "plpgsql",
    body: sqlText`begin return new; end`,
    dependsOn: [tasks],
  });
  const fired = trigger("tasks_when", {
    on: tasks,
    timing: "before",
    events: ["update"],
    level: "row",
    calls: touch,
    when: sqlText`OLD.title IS DISTINCT FROM NEW.title`,
  });
  const app = schema({ tables: [tasks], functions: [touch], triggers: [fired] });
  const object = app.catalog.objects.find((item) => item.kind === "trigger");
  expect(object?.kind).toBe("trigger");
  if (object?.kind !== "trigger") throw new Error("expected trigger");
  expect(object.definition.when).toBe("OLD.title IS DISTINCT FROM NEW.title");
  const columns = object.dependencies
    .filter((edge) => edge.target.kind === "column")
    .map((edge) => (edge.target.kind === "column" ? edge.target.name : ""));
  expect(columns).toEqual(["title"]);
  const missing = capture(
    () =>
      schema({
        tables: [tasks],
        functions: [touch],
        triggers: [
          trigger("bad_when", {
            on: tasks,
            timing: "before",
            events: ["update"],
            level: "row",
            calls: touch,
            when: sqlText`OLD.missing IS DISTINCT FROM NEW.missing`,
          }),
        ],
      }).catalog,
  );
  expect(missing.code).toBe("OKM1020");
  expect(missing.message).toContain("missing");
});

test("overloads are distinct and a plan creates tables, then functions, then triggers", () => {
  const byText = fn("slugify", {
    arguments: [{ name: "title", type: t.text() }],
    returns: t.text(),
    language: "plpgsql",
    body: sqlText`begin return title; end`,
    dependsOn: [{ table: tasks, column: "title" }],
  });
  const byCount = fn("slugify", {
    arguments: [{ name: "n", type: t.integer() }],
    returns: t.text(),
    language: "plpgsql",
    body: sqlText`begin return n::text; end`,
    dependsOn: [tasks],
  });
  const touch = fn("touch", {
    returns: triggerType,
    language: "plpgsql",
    volatility: "volatile",
    body: sqlText`begin return new; end`,
    dependsOn: [tasks],
  });
  const fired = trigger("tasks_touch", {
    on: tasks,
    timing: "before",
    events: ["update"],
    level: "row",
    updateOf: ["title"],
    calls: touch,
  });
  const app = schema({
    tables: [tasks],
    functions: [byText, byCount, touch],
    triggers: [fired],
  });
  const functions = app.catalog.objects.filter((object) => object.kind === "function");
  const signatures = functions.map((object) =>
    object.kind === "function"
      ? `${object.identity.name}(${object.identity.argTypes.join(",")})`
      : "",
  );
  expect(signatures.sort()).toEqual(["slugify(integer)", "slugify(text)", "touch()"]);
  const triggerObject = app.catalog.objects.find((object) => object.kind === "trigger");
  expect(triggerObject?.dependencies.map((edge) => edge.target.kind).sort()).toEqual([
    "column",
    "function",
    "table",
  ]);
  const sql = statements(catalog([]), app.catalog);
  expect(indexOf(sql, "create table")).toBeLessThan(indexOf(sql, "create function"));
  expect(indexOf(sql, 'create function "public"."slugify"')).toBeLessThan(
    indexOf(sql, "create trigger"),
  );
  expect(sql.some((step) => step.includes("update of"))).toBe(true);
});

test("a rename recreates a function and replaces a trigger whose body mentions the old name", () => {
  const notes = table("notes", { id: t.identity(), title: t.text() });
  const length = fn("title_len", {
    returns: t.integer(),
    language: "sql",
    body: sqlText`select length("title")`,
    dependsOn: [{ table: notes, column: "title" }],
  });
  const named = fn("notes_title_len", {
    returns: t.integer(),
    language: "sql",
    body: sqlText`select length("title")`,
    dependsOn: [{ table: notes, column: "title" }],
  });
  const counted = fn("note_count", {
    returns: t.bigint(),
    language: "sql",
    body: sqlText`select count(*) from "notes"`,
    dependsOn: [notes],
  });
  const guard = fn("guard", {
    returns: triggerType,
    language: "plpgsql",
    body: sqlText`begin return new; end`,
    dependsOn: [notes],
  });
  const fired = trigger("notes_guard", {
    on: notes,
    timing: "before",
    events: ["update"],
    level: "row",
    calls: guard,
    when: sqlText`OLD."title" is not null`,
  });
  const before = schema({
    tables: [notes],
    functions: [length, named, counted, guard],
    triggers: [fired],
  });

  const renamed = table("notes", {
    id: t.identity(),
    heading: t.text().renamedFrom("title"),
  });
  const lengthAfter = fn("title_len", {
    returns: t.integer(),
    language: "sql",
    body: sqlText`select length("heading")`,
    dependsOn: [{ table: renamed, column: "heading" }],
  });
  const namedAfter = fn("notes_heading_len", {
    returns: t.integer(),
    language: "sql",
    body: sqlText`select length("heading")`,
    dependsOn: [{ table: renamed, column: "heading" }],
  });
  const guardAfter = fn("guard", {
    returns: triggerType,
    language: "plpgsql",
    body: sqlText`begin return new; end`,
    dependsOn: [renamed],
  });
  const firedAfter = trigger("notes_guard", {
    on: renamed,
    timing: "before",
    events: ["update"],
    level: "row",
    calls: guardAfter,
    when: sqlText`OLD."heading" is not null`,
  });
  const after = schema({
    tables: [renamed],
    functions: [lengthAfter, namedAfter, counted, guardAfter],
    triggers: [firedAfter],
  });
  const sql = planMigration({
    before: before.catalog,
    after: after.catalog,
    renames: schemaDeclarations(after).renames,
    name: "rename-body",
  })
    .steps.map((step) => step.sql)
    .join("\n");
  expect(sql).toContain('create or replace function "public"."title_len"');
  expect(sql).toContain('length("heading")');
  expect(sql).toContain('drop function "public"."notes_title_len"');
  expect(sql).toContain('create function "public"."notes_heading_len"');
  expect(sql).toContain('create or replace trigger "notes_guard"');
  expect(sql).not.toContain('drop trigger "notes_guard"');
  expect(sql).toContain('OLD."heading" is not null');

  const posts = table("posts", { id: t.identity() }, { renamedFrom: "notes" });
  const countedAfter = fn("note_count", {
    returns: t.bigint(),
    language: "sql",
    body: sqlText`select count(*) from "posts"`,
    dependsOn: [posts],
  });
  const moved = schema({ tables: [posts], functions: [countedAfter] });
  const tableSql = planMigration({
    before: schema({ tables: [notes], functions: [counted] }).catalog,
    after: moved.catalog,
    renames: schemaDeclarations(moved).renames,
    name: "rename-table-body",
  })
    .steps.map((step) => step.sql)
    .join("\n");
  expect(tableSql).toContain('create or replace function "public"."note_count"');
  expect(tableSql).toContain('from "posts"');
});

test("a compatible body change is create or replace and an incompatible one recreates the trigger", () => {
  const before = declared(t.integer(), "begin return 1; end", true);
  const replaced = declared(t.integer(), "begin return 2; end", true);
  const compatible = planMigration({
    before: before.catalog,
    after: replaced.catalog,
    name: "body",
  });
  expect(compatible.steps.map((step) => step.sql).join("\n")).toContain(
    "create or replace function",
  );
  expect(compatible.steps.some((step) => step.behavior === "change")).toBe(true);
  expect(compatible.steps.some((step) => step.sql.startsWith("drop "))).toBe(false);
  expect(compatible.steps.some((step) => step.sql.includes("search_path"))).toBe(true);
  const printed = formatPlan(compatible);
  expect(printed).toContain("-- behavior: change");
  expect(parsePlan(printed).steps.some((step) => step.behavior === "change")).toBe(true);

  const incompatible = planMigration({
    before: before.catalog,
    after: declared(t.text(), "begin return 'a'; end").catalog,
    name: "returns",
  });
  const sql = incompatible.steps.map((step) => step.sql);
  expect(sql.join("\n").toLowerCase()).not.toContain("cascade");
  expect(sql.some((step) => step.startsWith("create or replace"))).toBe(false);
  expect(indexOf(sql, "drop trigger")).toBeLessThan(indexOf(sql, "drop function"));
  expect(indexOf(sql, "drop function")).toBeLessThan(indexOf(sql, "create function"));
  expect(indexOf(sql, "create function")).toBeLessThan(indexOf(sql, "create trigger"));
});

test("dropping a table drops its trigger before its function, and a leftover dependent is refused", () => {
  const app = declared(t.integer(), "begin return 1; end", true);
  const sql = statements(app.catalog, catalog([]));
  expect(indexOf(sql, "drop trigger")).toBeLessThan(indexOf(sql, "drop function"));
  expect(indexOf(sql, "drop function")).toBeLessThan(indexOf(sql, "drop table"));
  expect(sql.join("\n").toLowerCase()).not.toContain("cascade");

  const after = {
    version: app.catalog.version,
    objects: app.catalog.objects.filter((object) => object.kind !== "function"),
  };
  const refused = capture(() => planMigration({ before: app.catalog, after, name: "stuck" }));
  expect(refused.code).toBe("OKM1821");
});

test("timestamps enforcement contributes its function and trigger", () => {
  const app = schema({
    casing: "snake",
    tables: [
      table(
        "notes",
        { id: t.text().primaryKey() },
        { traits: [timestamps({ enforce: "trigger" })] },
      ),
    ],
  });
  expect(formatTriggers(app.catalog.objects)).toBe("notes: notes_touch\n");
  const fnObject = app.catalog.objects.find((object) => object.kind === "function");
  expect(fnObject?.identity).toMatchObject({ name: "okm_touch_updated_at", argTypes: [] });
  expect(fnObject?.provenance).toEqual({ origin: "trait", name: "timestamps" });
});

test("okm doctor explains a code and lists triggers", async () => {
  const explained: string[] = [];
  await run(["doctor", "OKM1823"], {
    stdout: (text) => explained.push(text),
  });
  expect(explained.join("")).toContain("search_path");

  const root = repoRoot();
  const cwd = mkdtempSync(join(tmpdir(), "okm-doctor-"));
  try {
    writeFileSync(
      join(cwd, "schema.ts"),
      [
        `import { fn, trigger, triggerType } from ${JSON.stringify(join(root, "src/dialects/pg/fn/index.ts"))};`,
        `import { schema, sql, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
        'const tasks = table("tasks", { id: t.text().primaryKey() });',
        'const touch = fn("touch", { returns: triggerType, language: "plpgsql", body: sql`begin return new; end`, dependsOn: [tasks] });',
        "export const app = schema({",
        "  tables: [tasks],",
        "  functions: [touch],",
        '  triggers: [trigger("tasks_touch", { on: tasks, timing: "before", events: ["update"], level: "row", calls: touch })],',
        "});",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "okmodel.config.ts"),
      [
        `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
        'export default defineConfig({ schema: "./schema.ts", migrations: "./migrations" });',
        "",
      ].join("\n"),
    );
    mkdirSync(join(cwd, "migrations"));
    const lines: string[] = [];
    await run(["doctor"], { cwd, stdout: (text) => lines.push(text) });
    expect(lines.join("")).toBe("tasks: tasks_touch\n");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

function declared(returns: RoutineType, body: string, definer = false) {
  const slug = fn("slugify", {
    arguments: [{ name: "title", type: t.text() }],
    returns,
    language: "plpgsql",
    body: sqlText`${body}`,
    dependsOn: [tasks],
    ...(definer ? { security: "definer" as const, searchPath: "public" } : {}),
  });
  return schema({
    tables: [tasks],
    functions: [slug],
    triggers: [
      trigger("tasks_touch", {
        on: tasks,
        timing: "before",
        events: ["update"],
        level: "row",
        calls: slug,
      }),
    ],
  });
}

function statements(
  before: ReturnType<typeof declared>["catalog"],
  after: ReturnType<typeof declared>["catalog"],
): string[] {
  return planMigration({ before, after, name: "move" }).steps.map((step) => step.sql);
}

function indexOf(sql: readonly string[], needle: string): number {
  const found = sql.findIndex((step) => step.includes(needle));
  expect(found, needle).toBeGreaterThanOrEqual(0);
  return found;
}

function capture(runBody: () => unknown): OkmError {
  try {
    runBody();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a rejection");
}
