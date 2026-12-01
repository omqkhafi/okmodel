/**
 * A `primaryKey` list that leaves out an identity column is refused, and the message names the fix.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";

function refusal(build: () => unknown): OkmError {
  try {
    build();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected the schema to be refused");
}

test("a primaryKey list without the identity column is refused and names the column to add", () => {
  const error = refusal(
    () =>
      schema({
        tables: [
          table(
            "entries",
            { orgId: t.integer(), seq: t.identity(), note: t.text() },
            { primaryKey: ["orgId", "note"] },
          ),
        ],
      }).catalog,
  );
  expect(error.code).toBe("OKM1020");
  expect(error.message).toContain("entries");
  expect(error.message).toContain("seq");
  expect(error.message).toContain("primaryKey");
  expect(error.message).toMatch(/add seq to primaryKey/i);
});

test("a second column-level primary key beside an identity column is still refused", () => {
  const error = refusal(
    () =>
      schema({
        tables: [table("entries", { id: t.identity(), code: t.text().primaryKey() })],
      }).catalog,
  );
  expect(error.code).toBe("OKM1020");
  expect(error.message).toContain("more than one primary key");
});
