/**
 * Every option object a definition takes refuses a key or a value it does not take, with one code
 * (OKM1120), one sentence, and a fix that lists what is accepted.
 *
 * Each row is `[label, call, code, part of the message, part of the fix]`. Nothing here opens a
 * database: a definition refuses at the call, or when `schema()` builds the catalog.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { index, schema, t, table, sql } from "../src/dialects/pg/index.js";
import { fn, trigger, triggerType } from "../src/dialects/pg/fn/index.js";
import { view } from "../src/dialects/pg/view/index.js";
import { sequence } from "../src/dialects/pg/seq/index.js";
import "../src/dialects/pg/policy.js";
import { archivable, sortable, timestamps, trait } from "../src/runtime/traits/index.js";

const any = (value: unknown): never => value as never;
const columns = () => ({ id: t.integer().primaryKey(), title: t.text(), at: t.timestamptz() });
const build = (options: unknown) => () =>
  schema({ tables: [table("a", columns(), any(options))] }).catalog;

type Row = readonly [string, () => unknown, string, string, string];

const rows: readonly Row[] = [
  // table() and schema()
  [
    "table: an unknown key",
    build({ nope: 1 }),
    "OKM1120",
    "Table a does not accept the option `nope`.",
    "Accepted options: checks, comment, exclusions, foreignKeys",
  ],
  [
    "table: a close key",
    build({ preset: {} }),
    "OKM1120",
    "Table a does not accept the option `preset`.",
    "Did you mean `presets`?",
  ],
  [
    "table: reference was renamed",
    build({ reference: {} }),
    "OKM1120",
    "Table a does not accept the option `reference`. Did you mean `requiredRows`?",
    "Use `requiredRows`.",
  ],
  [
    "table: computed belongs in the schema",
    build({ computed: {} }),
    "OKM1120",
    "Table a does not accept the option `computed`.",
    "`computed` is declared in schema({ computed }), not on a table.",
  ],
  [
    "schema: an unknown key",
    () => schema(any({ tables: [], nope: 1 })),
    "OKM1120",
    "schema() does not accept the option `nope`.",
    "Accepted options: casing, computed, defaults",
  ],
  [
    "schema: requires takes postgres",
    () => schema(any({ tables: [], requires: { nope: 1 } })),
    "OKM1120",
    "schema({ requires }) does not accept the option `nope`.",
    "Accepted options: postgres.",
  ],
  // storage
  [
    "storage: an unknown key",
    build({ storage: { toast: 1 } }),
    "OKM1120",
    "Table a storage does not accept the option `toast`.",
    "Accepted options: unlogged, fillfactor, autovacuum.",
  ],
  [
    "storage.autovacuum: an unknown key",
    build({ storage: { autovacuum: { vacuumThresold: 1 } } }),
    "OKM1120",
    "Table a storage.autovacuum does not accept the option `vacuumThresold`.",
    "Did you mean `vacuumThreshold`?",
  ],
  // sub-objects of table()
  [
    "requiredRows: an unknown key",
    build({ requiredRows: { key: "id", rows: [], nope: 1 } }),
    "OKM1120",
    "Table a requiredRows does not accept the option `nope`.",
    "Accepted options: key, rows.",
  ],
  [
    "checks: an unknown key",
    build({ checks: { positive: { expression: () => 1, nope: 1 } } }),
    "OKM1120",
    "Check a.positive does not accept the option `nope`.",
    "Accepted options: expression, enforced, comment.",
  ],
  [
    "foreignKeys: an unknown key",
    build({
      foreignKeys: () => ({
        owner: { columns: ["id"], references: { table: "a", columns: ["id"] }, nope: 1 },
      }),
    }),
    "OKM1120",
    "Foreign key a.owner does not accept the option `nope`.",
    "Accepted options: columns, references, onDelete",
  ],
  [
    "foreignKeys: references takes table and columns",
    build({
      foreignKeys: () => ({
        owner: { columns: ["id"], references: { table: "a", columns: ["id"], nope: 1 } },
      }),
    }),
    "OKM1120",
    "Foreign key a.owner references does not accept the option `nope`.",
    "Accepted options: table, columns.",
  ],
  [
    "primaryKey: an unknown key",
    build({ primaryKey: { columns: ["id"], nope: 1 } }),
    "OKM1120",
    "Table a primaryKey does not accept the option `nope`.",
    "Accepted options: columns, withoutOverlaps.",
  ],
  [
    "policies: an unknown key in one policy",
    build({ policies: () => ({ read: { for: "select", using: true, nope: 1 } }) }),
    "OKM1120",
    "Policy read on a does not accept the option `nope`.",
    "Accepted options: for, as, to, using, check, comment.",
  ],
  [
    "rls: an unknown key",
    build({ rls: { nope: true } }),
    "OKM1120",
    "Table a rls does not accept the option `nope`.",
    "Accepted options: enable, force.",
  ],
  [
    "exclusions: an unknown key",
    build({ exclusions: () => ({ span: { on: [["at", "overlaps"]], nope: 1 } }) }),
    "OKM1120",
    "Exclusion a.span does not accept the option `nope`.",
    "Accepted options: on, where, deferrable, comment.",
  ],
  // index()
  [
    "index().with(): an unknown btree parameter",
    build({ indexes: (c: any) => [index(c.title).with(any({ nope: 1 }))] }),
    "OKM1120",
    "index().with() on btree does not accept the option `nope`.",
    "Accepted options: fillfactor, deduplicate_items.",
  ],
  [
    "index().using(gin).with(): an unknown parameter",
    build({
      indexes: (c: any) => [
        index(c.title)
          .using("gin")
          .with(any({ fillfactor: 70 })),
      ],
    }),
    "OKM1120",
    "index().with() on gin does not accept the option `fillfactor`.",
    "Accepted options: fastupdate, gin_pending_list_limit.",
  ],
  [
    "index().using(): a second argument is not dropped",
    build({ indexes: (c: any) => [(index(c.title) as any).using("gin", { fastupdate: true })] }),
    "OKM1120",
    "index().using() does not accept a plain object for a second argument.",
    "Storage parameters go in .with().",
  ],
  // traits
  [
    "trait(): an unknown key",
    () => trait("x", any({ fields: {}, nope: 1 })),
    "OKM1120",
    "trait() does not accept the option `nope`.",
    "Accepted options: fields, indexes, meta, presets, sealed, touch.",
  ],
  [
    "trait(): methods is not an option",
    () => trait("x", any({ fields: {}, methods: {} })),
    "OKM1120",
    "trait() does not accept the option `methods`.",
    "Accepted options: fields, indexes, meta, presets, sealed, touch.",
  ],
  [
    "timestamps(): an unknown key",
    () => timestamps(any({ nope: 1 })),
    "OKM1120",
    "timestamps() does not accept the option `nope`.",
    "Accepted options: enforce.",
  ],
  [
    "timestamps(): enforce names its value",
    () => timestamps(any({ enforce: "always" })),
    "OKM1120",
    'timestamps() does not accept `"always"` for the option `enforce`.',
    'Pass enforce: "trigger"',
  ],
  [
    "archivable(): an unknown key",
    () => archivable(any({ nope: 1 })),
    "OKM1120",
    "archivable() does not accept the option `nope`.",
    "Accepted options: cascade.",
  ],
  [
    "archivable(): strategy has a note",
    () => archivable(any({ strategy: "table" })),
    "OKM1120",
    "archivable() does not accept the option `strategy`.",
    "Leave strategy out. Archived rows stay in the table. A separate archive table is not available yet. Accepted options: cascade.",
  ],
  [
    "sortable(): groupBy is a column name",
    () => sortable(any({})),
    "OKM1120",
    "sortable() does not accept a plain object for groupBy.",
    "Pass a column name.",
  ],
  // routines, views, sequences
  [
    "fn(): an argument takes name, type, mode, default",
    () =>
      fn(
        "f",
        any({
          language: "sql",
          returns: t.integer(),
          body: sql`select 1`,
          arguments: [{ name: "a", type: t.integer(), nope: 1 }],
        }),
      ),
    "OKM1120",
    "Function f argument a does not accept the option `nope`.",
    "Accepted options: name, type, mode, default.",
  ],
  [
    "trigger(): referencing takes old and new",
    () => {
      const notes = table("notes", columns());
      const rowFn = fn("note_rows", {
        returns: triggerType,
        language: "plpgsql",
        dependsOn: [notes],
        body: sql`begin return null; end`,
      });
      return schema({
        tables: [notes],
        functions: [rowFn],
        triggers: [
          trigger(
            "after_notes",
            any({
              on: notes,
              timing: "after",
              events: ["insert"],
              level: "statement",
              referencing: { new: "rows", nope: 1 },
              calls: rowFn,
            }),
          ),
        ],
      }).catalog;
    },
    "OKM1120",
    "Trigger after_notes referencing does not accept the option `nope`.",
    "Accepted options: old, new.",
  ],
  [
    "view(): security takes definer",
    () =>
      view("v", any({ tables: [], security: { definer: "reporting", nope: 1 } }), () => any({})),
    "OKM1120",
    "View v security does not accept the option `nope`.",
    "Accepted options: definer.",
  ],
  [
    "sequence(): cycle is true or false",
    () => sequence("s", any({ cycle: "yes" })),
    "OKM1120",
    'sequence() does not accept `"yes"` for the option `cycle`.',
    "Pass true or false.",
  ],
  [
    "sequence(): as names its values",
    () => sequence("s", any({ as: "numeric" })),
    "OKM1120",
    'sequence() does not accept `"numeric"` for the option `as`.',
    'Pass "smallint", "integer", or "bigint"',
  ],
  [
    "sequence(): reset names its values",
    () => sequence("s", any({ reset: "hourly" })),
    "OKM1120",
    'sequence() does not accept `"hourly"` for the option `reset`.',
    'Pass "day", "week", "month", "quarter", or "year"',
  ],
];

test.each(rows)("%s", (_label, call, code, message, fix) => {
  let thrown: unknown;
  try {
    call();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(OkmError);
  const error = thrown as OkmError;
  expect(error.code).toBe(code);
  expect(error.message).toContain(message);
  expect(error.fix.summary).toContain(fix);
});

test("an unknown key is never OKM1060 or OKM1061 on a definition", () => {
  for (const [, call, code] of rows) {
    expect(code).toBe("OKM1120");
    try {
      call();
    } catch (error) {
      expect((error as OkmError).code).not.toBe("OKM1060");
      expect((error as OkmError).code).not.toBe("OKM1061");
    }
  }
});

test("a wrong content of a definition stays OKM1060", () => {
  const thrown = (call: () => unknown): OkmError => {
    try {
      call();
    } catch (error) {
      return error as OkmError;
    }
    throw new Error("expected a refusal");
  };
  expect(thrown(() => t.text().picklist([])).code).toBe("OKM1060");
  expect(thrown(() => table("a", columns(), { storage: { fillfactor: 9 } })).code).toBe("OKM1060");
  expect(thrown(() => sequence("s", { start: 1.5 })).code).toBe("OKM1060");
});
