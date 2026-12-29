/**
 * What `okm check` and `okm push` say about an INVALID index, for each owner of the build.
 */

import { expect, test } from "bun:test";

import {
  invalidIndexRepair,
  type InvalidIndexReport,
} from "../src/tooling/migrate/invalid-index.js";

const plain = { schema: "public", name: "n_s_idx", unique: false, partitioned: false };
const unique = { ...plain, unique: true };
const CREATE = 'create index concurrently "n_s_idx" on "public"."n" ("s")';

function step(migrationId: string, kind = "create-index", state = "started") {
  return { migrationId, stepIndex: "0", kind, state };
}

function report(
  indexes: InvalidIndexReport["indexes"],
  steps: InvalidIndexReport["steps"] = [],
): InvalidIndexReport {
  return { indexes, steps };
}

test("a migration step in flight is finished by apply, from check and from push", () => {
  const found = report([plain], [step("0002_s")]);
  for (const from of ["push", [CREATE]] as const) {
    const { lines, fix } = invalidIndexRepair(found, from);
    expect(lines).toEqual([
      'Index "public"."n_s_idx" is INVALID (pg_index.indisvalid is false).',
      "okm_steps 0002_s step 0 is started.",
      'drop index concurrently "public"."n_s_idx"',
    ]);
    expect(fix).toBe(
      'Run the drop index statement above for "public"."n_s_idx". Then run okm migrate apply, which finishes the step.',
    );
  }
  const failed = invalidIndexRepair(
    report([plain], [step("0002_s", "create-index", "failed")]),
    [],
  );
  expect(failed.fix).toContain("okm migrate apply");
});

test("without a step in flight, push rebuilds and check points at its statement", () => {
  expect(invalidIndexRepair(report([plain]), "push").fix).toBe(
    'Run the drop index statement above for "public"."n_s_idx". Then run okm push again, which rebuilds what the schema declares.',
  );
  expect(invalidIndexRepair(report([plain]), [CREATE]).fix).toBe(
    'Run the drop index statement above for "public"."n_s_idx". Then run the create index statement above for "n_s_idx".',
  );
  // A step of another kind does not own the index.
  expect(
    invalidIndexRepair(report([plain], [step("0002_s", "add-constraint")]), [CREATE]).fix,
  ).toBe(
    'Run the drop index statement above for "public"."n_s_idx". Then run the create index statement above for "n_s_idx".',
  );
});

test("a step push left is not one apply can finish", () => {
  const { fix } = invalidIndexRepair(report([plain], [step("push-2")]), [CREATE]);
  expect(fix).toContain("Then run okm push, which finishes the step.");
  expect(fix).not.toContain("okm migrate apply");
});

test("a unique index says what usually breaks it", () => {
  const { fix } = invalidIndexRepair(report([unique]), "push");
  expect(fix).toStartWith("Duplicate rows are the usual cause for a unique index.");
  expect(invalidIndexRepair(report([plain]), "push").fix).not.toContain("Duplicate");
});

test("an index the schema does not declare is only dropped", () => {
  expect(invalidIndexRepair(report([unique]), []).fix).toBe(
    'Run the drop index statement above for "public"."n_s_idx". The schema declares no such index, so there is nothing to rebuild.',
  );
});

test("a constraint needs the statement that attaches its index", () => {
  const { fix } = invalidIndexRepair(report([plain]), [
    CREATE,
    'alter table "public"."n" add constraint "n_s_idx" unique using index "n_s_idx"',
  ]);
  expect(fix).toEndWith(
    'Then run the create index statement above for "n_s_idx", and the statements after it up to the last one that names "n_s_idx".',
  );
});

test("each index has its own drop, quoted, in its own schema", () => {
  const other = { ...plain, schema: "Oth er", name: 'We "ird' };
  const { lines, fix } = invalidIndexRepair(report([plain, other], [step("0002_s")]), [CREATE]);
  expect(lines.slice(-2)).toEqual([
    'drop index concurrently "public"."n_s_idx"',
    'drop index concurrently "Oth er"."We ""ird"',
  ]);
  // One step cannot own two indexes.
  expect(fix).toContain("If okm check still reports a missing index");
});

test("the index of a partitioned table is dropped without concurrently", () => {
  expect(invalidIndexRepair(report([{ ...plain, partitioned: true }]), "push").lines.at(-1)).toBe(
    'drop index "public"."n_s_idx"',
  );
});
