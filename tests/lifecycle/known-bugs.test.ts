/**
 * Known-bug matching, rename names, destructive allows, and the skip budget.
 */

import fc from "fast-check";
import { expect, test } from "bun:test";

import { OkmError } from "../../src/contracts/error.js";
import { allowFlagsOf } from "../../packages/harness/src/lifecycle-project.js";
import { applyEvolution } from "./evolve.js";
import { distinctTableName, lifecycleCaseArb } from "./grammar.js";
import { matchKnownBug } from "./known-bugs.js";
import { sqlName, type SchemaModel } from "./model.js";
import { formatLifecycleReport, formatSlowestCases, knownSkipExceedsBudget } from "./report.js";

test("a replica expression reprint is skipped only on that channel", () => {
  // Any case on a standby, not only a trigger `when`: the okm_steps check is reprinted too.
  const bug = matchKnownBug(
    ["role-replica"],
    "OKM1896: A check or picklist is reprinted on a temporary table",
  );
  expect(bug?.id).toBe("NEW-3");
  expect(bug?.channel).toBe("okm check --target replica");
  expect(bug?.repro.split("\n").length).toBeLessThanOrEqual(15);
  expect(
    matchKnownBug(["role-owner", "trigger-when"], "OKM1896: A check or picklist"),
  ).toBeUndefined();
  expect(matchKnownBug(["role-replica"], "OKM1851: Target default is not empty")).toBeUndefined();
  // NEW-4 is a coded refusal now (creator-scratch-pg.test.ts), so it matches nothing.
  expect(
    matchKnownBug(["role-creator"], "driver: permission denied for database okm_example"),
  ).toBeUndefined();
  const clash = matchKnownBug(
    ["clash-index", "role-superuser"],
    'driver: relation "tasks_code_idx" already exists',
  );
  expect(clash?.id).toBe("NEW-5");
  expect(clash?.repro.split("\n").length).toBeLessThanOrEqual(15);
  expect(matchKnownBug(["start-clash"], "relation already exists")).toBeUndefined();
  const view = matchKnownBug(
    ["role-replica", "view"],
    "driver: cannot execute CREATE SCHEMA in a read-only transaction",
  );
  expect(view?.id).toBe("NEW-6");
  expect(view?.repro.split("\n").length).toBeLessThanOrEqual(15);
  expect(
    matchKnownBug(["view"], "cannot execute CREATE SCHEMA in a read-only transaction"),
  ).toBeUndefined();
});

test("a known bug needs the failure message and the feature", () => {
  expect(matchKnownBug(["generated"], "drift")).toBeUndefined();
  expect(
    matchKnownBug(["index-partial"], "history differs from the stored catalog"),
  ).toBeUndefined();
  expect(
    matchKnownBug(["generated", "identity"], "0001_init: history differs from the stored catalog"),
  ).toBeUndefined();
});

test("bugs fixed by #537 and bugs this grammar cannot reach do not match", () => {
  for (const id of [
    "N-10",
    "N-11",
    "N-35",
    "N-36",
    "N-37",
    "N-102",
    "N-118",
    "N-119",
    "N-123",
    "N-126",
    "N-135",
    "NEW-1",
    "NEW-2",
  ]) {
    expect(matchKnownBug([id], id)?.id).not.toBe(id);
  }
  expect(matchKnownBug(["trigger-when"], "anything")).toBeUndefined();
  expect(matchKnownBug(["namespace", "view"], "drift")).toBeUndefined();
  expect(matchKnownBug(["fk-no-action"], "foreign key")).toBeUndefined();
  expect(matchKnownBug(["domain"], "domain")).toBeUndefined();
});

test("the report names ran, passed, known, and unknown", () => {
  expect(formatLifecycleReport({ ran: 40, passed: 30, known: 8, unknown: 2 })).toBe(
    "[lifecycle] ran=40 passed=30 known=8 unknown=2",
  );
  expect(knownSkipExceedsBudget({ ran: 40, passed: 30, known: 10, unknown: 0 })).toBe(false);
  expect(knownSkipExceedsBudget({ ran: 40, passed: 21, known: 19, unknown: 0 })).toBe(true);
  expect(knownSkipExceedsBudget({ ran: 20, passed: 14, known: 6, unknown: 0 })).toBe(false);
  expect(knownSkipExceedsBudget({ ran: 20, passed: 9, known: 11, unknown: 0 })).toBe(true);
  expect(knownSkipExceedsBudget({ ran: 300, passed: 203, known: 97, unknown: 0 })).toBe(false);
  expect(knownSkipExceedsBudget({ ran: 300, passed: 202, known: 98, unknown: 0 })).toBe(true);
  expect(knownSkipExceedsBudget({ ran: 0, passed: 0, known: 0, unknown: 0 })).toBe(false);
});

test("the run line names the three slowest cases, longest first", () => {
  const cases = [
    { ms: 800, tags: ["a"] },
    { ms: 111_034, tags: ["generated", "role-creator"] },
    { ms: 4_630, tags: ["fk"] },
    { ms: 94_747, tags: ["generated"] },
  ];
  expect(formatSlowestCases(cases)).toBe(
    "slowest=[111.0s generated,role-creator; 94.7s generated; 4.6s fk]",
  );
  expect(formatSlowestCases([])).toBe("slowest=[]");
});

test("a rename records the SQL name the snapshot stored", () => {
  const model: SchemaModel = {
    casing: "snake",
    tenancy: false,
    trgm: false,
    tables: [
      {
        key: "tasks",
        name: "Note6",
        columns: [],
        indexes: [],
        checks: [],
        archive: false,
        versioned: false,
      },
    ],
    triggers: [],
    views: [],
  };
  const next = applyEvolution(model, {
    kind: "renameTable",
    tableKey: "tasks",
    nextName: "Note6_v2",
  });
  expect(next.tables[0]?.renamedFrom).toBe(sqlName("snake", "Note6"));
  expect(next.tables[0]?.renamedFrom).toBe("note6");
});

test("a drop leaves a generated expression's source column", () => {
  fc.assert(
    fc.property(lifecycleCaseArb, (item) => {
      let model = item.initial;
      for (const step of item.evolutions) {
        if (step.kind === "dropColumn") {
          const table = model.tables.find((candidate) => candidate.key === step.tableKey);
          const column = table?.columns.find((candidate) => candidate.key === step.columnKey);
          if (table !== undefined && column !== undefined) {
            const quoted = `"${column.name}"`;
            for (const other of table.columns) {
              if (other.generated === undefined) continue;
              expect(other.generated.includes(quoted)).toBe(false);
            }
          }
        }
        model = applyEvolution(model, step);
      }
    }),
    { numRuns: 400, seed: 20261024 },
  );
});

test("an evolution does not add a second index on the same columns", () => {
  fc.assert(
    fc.property(lifecycleCaseArb, (item) => {
      let model = item.initial;
      const seen = (indexes: readonly { readonly columns: readonly string[] }[]): void => {
        const names = indexes.map((index) => index.columns.join("\0"));
        expect(new Set(names).size).toBe(names.length);
      };
      for (const table of model.tables) seen(table.indexes);
      for (const step of item.evolutions) {
        model = applyEvolution(model, step);
        for (const table of model.tables) seen(table.indexes);
      }
    }),
    { numRuns: 200, seed: 20261024 },
  );
});

test("a child table does not reuse the parent name", () => {
  expect(distinctTableName("authors", ["authors"], "omit")).toBe("authors_b");
  expect(distinctTableName("Authors", ["authors"], "snake")).toBe("Authors_b");
  expect(sqlName("snake", distinctTableName("Authors", ["authors"], "snake"))).not.toBe("authors");
});

test("a generate refusal turns into one --allow flag per code", () => {
  const refusal = new OkmError(
    "OKM1510",
    "okm migrate apply would refuse this migration. Nothing was written.\nerror OKM1514 step 1: Dropping a domain can break columns that use it.\nerror OKM1532 step 3: validates a foreign key\nerror OKM1532 step 4: validates a foreign key",
  );
  expect(allowFlagsOf(refusal)).toEqual([
    "--ack",
    "OKM1514=the test acknowledges OKM1514",
    "--ack",
    "OKM1532=the test acknowledges OKM1532",
  ]);
  expect(() => allowFlagsOf(new OkmError("OKM1851", "Target default is not empty"))).toThrow();
});
