/**
 * The forms 0.11 had for validation are refused, and each refusal names what
 * to write instead (OKM1204).
 *
 * Compile-time refusals are in `validate-surface.test.ts`. This file runs the
 * same forms as a JavaScript caller, or a caller who cast past the types, writes
 * them. No database: every refusal comes before a pool is touched.
 */

import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { schema, table, text, uuid } from "../src/dialects/pg/index.js";
import * as validate from "../src/runtime/validate/index.js";
import { v } from "../src/runtime/validate/index.js";
import { repoRoot } from "../scripts/root.js";
import { stubClient, thrown } from "./validate-support.js";

const ruled = () => table("tasks", { id: uuid(), title: text().validate([v.trim()]) });
const plain = () => table("tasks", { id: uuid(), title: text() });

/** A removed form is refused with OKM1204 and a message that names the replacement. */
function refusal(call: () => unknown, mentions: readonly string[]): void {
  const error = thrown(call);
  expect(error.code).toBe("OKM1204");
  expect(error.kind).toBe("invalid");
  for (const word of mentions) expect(error.message).toContain(word);
  expect(error.fix.summary.length).toBeGreaterThan(0);
}

test("the table option `validation` is refused in every shape", () => {
  for (const value of [true, false, { enabled: true }, { enabled: false, style: "inline" }]) {
    refusal(
      () => schema({ tables: [table("a", { id: uuid() }, { validation: value } as never)] }),
      ["validation", "validate"],
    );
  }
});

test("the schema option `validation` is refused in every shape", () => {
  for (const value of [true, false, { onRead: false, style: "section" }]) {
    refusal(
      () => schema({ tables: [plain()], validation: value } as never),
      ["validation", "validate"],
    );
  }
});

test("`style` is refused on the table and on the schema, with the replacement named", () => {
  refusal(
    () => schema({ tables: [table("a", { id: uuid() }, { style: "inline" } as never)] }),
    ["style", "validate"],
  );
  refusal(() => schema({ tables: [plain()], style: "inline" } as never), ["style", "validate"]);
});

test("the table `validate` section and `$row` are refused, and a list of rules is not", () => {
  for (const value of [{ title: [] }, { $row: [] }, { title: [], $row: [] }]) {
    refusal(
      () =>
        schema({
          tables: [table("a", { id: uuid(), title: text() }, { validate: value } as never)],
        }),
      ["validate", "row rules"],
    );
  }
  expect(() =>
    schema({
      tables: [table("a", { id: uuid() }, { validate: [v.rule(() => true, "id", "ok")] })],
    }),
  ).not.toThrow();
});

test("a rule on a field that is not a value from `v` is refused, a Standard Schema included", () => {
  const standard = {
    "~standard": { version: 1 as const, vendor: "test", validate: (value: unknown) => ({ value }) },
  };
  for (const raw of [standard, { k: "trim" }, () => true, "trim"]) {
    refusal(() => text().validate([raw] as never), ["v.standard"]);
  }
  expect(() => text().validate([v.standard(standard)])).not.toThrow();
});

test("app.input and app.output are refused when a table validates", () => {
  const app = schema({ tables: [ruled()] });
  refusal(() => (app as unknown as { input: unknown }).input, ["app.input", "validators(app)"]);
  refusal(() => (app as unknown as { output: unknown }).output, ["app.output", "api.<table>.row"]);
  expect(Object.keys(app)).not.toContain("input");
  expect(Object.keys(app)).not.toContain("output");
});

test("every member 0.11 put on the table handle is refused, and the handle has no own key for it", () => {
  const db = stubClient(schema({ tables: [ruled()] })) as unknown as Record<
    string,
    Record<string, Record<string, unknown>>
  >;
  const tasks = db.tasks;
  if (tasks === undefined) throw new Error("expected tasks");
  for (const member of ["check", "validate", "pick", "omit", "~standard"]) {
    refusal(() => tasks.insert?.[member], ["validators(app)"]);
    expect(Object.keys(tasks.insert ?? {})).not.toContain(member);
  }
  refusal(() => tasks.update?.validate, ["validators(app)"]);
});

test("a table with no rule has none of the refusing members, so a typo stays undefined", () => {
  const db = stubClient(schema({ tables: [plain()] })) as unknown as Record<
    string,
    Record<string, Record<string, unknown>>
  >;
  expect(db.tasks?.insert?.check).toBeUndefined();
  const app = schema({ tables: [plain()] }) as unknown as { input?: unknown };
  expect(app.input).toBeUndefined();
});

test("the removed names are not exported and not in the source", () => {
  const banned = [
    "addSchemaHook",
    "addSchemaExtension",
    "preloadValidation",
    "SchemaExtras",
    "WithExtras",
    "attachValidation",
    "refuseMissingValidation",
  ];
  for (const name of banned) expect(Object.keys(validate)).not.toContain(name);
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith(".ts")) {
        const text = readFileSync(path, "utf8");
        for (const name of banned) if (text.includes(name)) found.push(`${path}: ${name}`);
      }
    }
  };
  walk(join(repoRoot(), "src"));
  expect(found).toEqual([]);
});
