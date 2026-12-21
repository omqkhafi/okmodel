/**
 * The 42501 message parser and the `forbidden` mapping, from hand-built driver
 * errors (decision:sqlstate-42501-is-a-typed-forbidden-error-with-a-reason).
 *
 * `tests/forbidden-error-pg.test.ts` covers the same messages from a live server.
 */

import { expect, test } from "bun:test";

import { mapDriverError } from "../src/adapters/lazy-errors.js";
import { mapPostgresError } from "../src/dialects/pg/errors.js";
import { parseForbidden, type ForbiddenMessage } from "../src/dialects/pg/forbidden.js";

function refusal(message: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), { code: "42501", ...extra });
}

test.each<[string, ForbiddenMessage]>([
  [
    'new row violates row-level security policy "see_none" for table "notes"',
    { reason: "policy", policy: "see_none", table: "notes", object: "notes" },
  ],
  [
    'new row violates row-level security policy for table "notes"',
    { reason: "policy", table: "notes", object: "notes" },
  ],
  [
    'new row violates row-level security policy (USING expression) for table "notes"',
    { reason: "policy", table: "notes", object: "notes" },
  ],
  [
    'new row violates row-level security policy "has space" for table "my notes"',
    {
      reason: "policy",
      policy: "has space",
      table: "my notes",
      object: "my notes",
    },
  ],
  [
    'new row violates row-level security policy "say "hi"" for table "a"b"',
    { reason: "policy", policy: 'say "hi"', table: 'a"b', object: 'a"b' },
  ],
  ["permission denied for table notes", { reason: "privilege", table: "notes", object: "notes" }],
  ["permission denied for view v", { reason: "privilege", table: "v", object: "v" }],
  ["permission denied for sequence s", { reason: "privilege", table: "s", object: "s" }],
  ["permission denied for schema app", { reason: "privilege", object: "app" }],
  ["permission denied for function f", { reason: "privilege", object: "f" }],
])("parseForbidden reads %s", (message, expected) => {
  expect(parseForbidden(message)).toEqual(expected);
});

test("parseForbidden has no words for another 42501", () => {
  expect(parseForbidden("must be owner of table notes")).toBeUndefined();
});

test("a missing grant is forbidden with reason privilege and no values", () => {
  const mapped = mapPostgresError(mapDriverError(refusal("permission denied for table notes")));
  expect(mapped.kind).toBe("forbidden");
  expect(mapped.code).toBe("forbidden");
  expect(mapped.sqlstate).toBe("42501");
  expect(mapped.table).toBe("notes");
  expect(mapped.fieldReason).toBe("privilege");
  expect(mapped.fix.summary).toContain('"notes"');
  expect(mapped.fix.summary).toContain("GRANT");
});

test("a named policy is reason policy with fields.policy and no command", () => {
  const mapped = mapPostgresError(
    mapDriverError(
      refusal('new row violates row-level security policy "p" for table "notes"', {
        table_name: "notes",
      }),
    ),
  );
  expect(mapped.kind).toBe("forbidden");
  expect(mapped.fieldReason).toBe("policy");
  expect(mapped.fields()).toEqual({ policy: "p" });
  expect(mapped.fix.summary).toContain('"p"');
});

test("an unnamed policy has no fields.policy", () => {
  const mapped = mapPostgresError(
    mapDriverError(refusal('new row violates row-level security policy for table "notes"')),
  );
  expect(mapped.fieldReason).toBe("policy");
  expect(mapped.fields()).toEqual({});
});

test("a SELECT policy on a write with RETURNING is reason returning", () => {
  const driver = mapDriverError(
    refusal('new row violates row-level security policy "see_none" for table "notes"'),
  );
  const found = mapPostgresError(driver, {
    write: { op: "update", returning: true, policyCommand: "select" },
  });
  expect(found.fieldReason).toBe("returning");
  expect(found.fields()).toEqual({ policy: "see_none" });
  expect(found.fix.summary).toBe(
    "This caller may update but not read the row. Pass { returning: false }.",
  );
  // No lookup answer, no RETURNING, or another command: the plain policy reason.
  for (const write of [
    { op: "insert", returning: true },
    { op: "insert", returning: false, policyCommand: "select" },
    { op: "insert", returning: true, policyCommand: "other" },
  ] as const) {
    expect(mapPostgresError(driver, { write }).fieldReason).toBe("policy");
  }
});

test("a refusal is never retried and never outcome unknown", () => {
  const mapped = mapPostgresError(mapDriverError(refusal("permission denied for table notes")));
  expect(mapped.retryable).toBe(false);
  expect(mapped.kind).not.toBe("outcome_unknown");
  expect(mapped.code).not.toBe("OKM1401");
});

test("a materialized view refresh keeps kind driver", () => {
  const view = mapPostgresError(
    mapDriverError(refusal("permission denied for materialized view v")),
  );
  expect(view.kind).toBe("driver");
  expect(view.fieldReason).toBe("not_owner");
});
