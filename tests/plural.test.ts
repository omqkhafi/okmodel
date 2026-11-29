/**
 * The one place a count meets its noun. No database.
 */

import { expect, test } from "bun:test";

import { counted, plural } from "../src/tooling/migrate/plural.js";
import { formatPullReport } from "../src/tooling/migrate/pull-emit.js";

test("a count spells the irregular plurals once", () => {
  expect(counted(1, "index")).toBe("1 index");
  expect(counted(2, "index")).toBe("2 indexes");
  expect(counted(0, "attempt")).toBe("0 attempts");
  expect(counted(1, "materialized view")).toBe("1 materialized view");
  expect(plural("policy")).toBe("policies");
  expect(plural("event trigger")).toBe("event triggers");
});

test("the pull report prints indexes, not indexs", () => {
  const text = formatPullReport(
    { tables: 1, functions: 0, triggers: 0, views: 0, materializedViews: 0 },
    [
      {
        kind: "index",
        key: "k1",
        label: "docs.docs_idx",
        reason: "a column of this index was not pulled",
        sql: "",
      },
    ],
  );
  expect(text).toContain("indexes: 1");
  expect(text).not.toContain("indexs");
});
