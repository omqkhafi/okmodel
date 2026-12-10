/**
 * The forms 0.11 had for validation are refused, and the refusal is the one every unknown or
 * wrongly shaped option gets (OKM1060 for a table or schema key, OKM1120 for a value).
 *
 * Compile-time refusals are in `validate-surface.test.ts`. This file runs the
 * same forms as a JavaScript caller, or a caller who cast past the types, writes
 * them. No database: every refusal comes before a pool is touched.
 */

import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { t, schema, table } from "../src/dialects/pg/index.js";
import * as validate from "../src/runtime/validate/index.js";
import { v } from "../src/runtime/validate/index.js";
import { repoRoot } from "../scripts/root.js";
import { stubClient, thrown } from "./validate-support.js";

const ruled = () => table("tasks", { id: t.uuid(), title: t.text().validate([v.trim()]) });
const plain = () => table("tasks", { id: t.uuid(), title: t.text() });

/** A removed form is refused with `code`, and the message names the option that was given. */
function refusal(code: string, call: () => unknown, mentions: readonly string[]): void {
  const error = thrown(call);
  expect(error.code).toBe(code);
  expect(error.kind).toBe("invalid");
  for (const word of mentions) expect(error.message).toContain(word);
  expect(error.fix.summary.length).toBeGreaterThan(0);
}

test("an unknown table option names the accepted options in the fix", () => {
  const error = thrown(() => table("a", { id: t.uuid() }, { validation: true } as never));
  expect(error.fix.summary).toContain("Accepted options:");
});

test("the table option `validation` and `style` are unknown table options", () => {
  for (const key of ["validation", "style"]) {
    for (const value of [true, false, { enabled: true }]) {
      refusal(
        "OKM1120",
        () => schema({ tables: [table("a", { id: t.uuid() }, { [key]: value } as never)] }),
        [`does not accept the option \`${key}\``],
      );
    }
  }
});

test("the schema options `validation` and `style` are unknown schema options", () => {
  for (const key of ["validation", "style"]) {
    for (const value of [true, false, { onRead: false, style: "section" }]) {
      refusal("OKM1120", () => schema({ tables: [plain()], [key]: value } as never), [
        `schema() does not accept the option \`${key}\``,
      ]);
    }
  }
});

test("the table `validate` section and `$row` are refused, and a list of rules is not", () => {
  for (const value of [{ title: [] }, { $row: [] }, { title: [], $row: [] }]) {
    refusal(
      "OKM1120",
      () =>
        schema({
          tables: [table("a", { id: t.uuid(), title: t.text() }, { validate: value } as never)],
        }),
      ["does not accept a plain object for the option `validate`"],
    );
  }
  expect(() =>
    schema({
      tables: [table("a", { id: t.uuid() }, { validate: [v.rule(() => true, "id", "ok")] })],
    }),
  ).not.toThrow();
});

test("a rule on a field that is not a value from `v` is refused, a Standard Schema included", () => {
  const standard = {
    "~standard": { version: 1 as const, vendor: "test", validate: (value: unknown) => ({ value }) },
  };
  for (const raw of [standard, { k: "trim" }, () => true, "trim"]) {
    const error = thrown(() => t.text().validate([raw] as never));
    expect(error.code).toBe("OKM1120");
    expect(error.message).toStartWith(".validate() does not accept ");
    expect(error.fix.summary).toContain("v.standard(schema)");
  }
  expect(() => t.text().validate([v.standard(standard)])).not.toThrow();
});

test("a removed member is undefined on the app, and on the table handle of a table that validates", () => {
  const app = schema({ tables: [ruled()] }) as unknown as Record<string, unknown>;
  expect(app.input).toBeUndefined();
  expect(app.output).toBeUndefined();
  expect(Object.keys(app)).not.toContain("input");
  expect(Object.keys(app)).not.toContain("output");
  const db = stubClient(schema({ tables: [ruled()] })) as unknown as Record<
    string,
    Record<string, Record<string, unknown>>
  >;
  const tasks = db.tasks;
  if (tasks === undefined) throw new Error("expected tasks");
  for (const member of ["check", "validate", "pick", "omit", "~standard"]) {
    expect(tasks.insert?.[member]).toBeUndefined();
    expect(Object.keys(tasks.insert ?? {})).not.toContain(member);
  }
  expect(tasks.update?.validate).toBeUndefined();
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
