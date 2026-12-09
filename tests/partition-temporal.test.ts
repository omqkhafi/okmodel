/**
 * A monthly timestamptz partition needs `Temporal`. Node 22 and 24 have none,
 * Node 26 and Bun 1.4 do. Without it the error is OKM1932, names the runtime,
 * and says what to use instead.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { partition } from "../src/dialects/pg/partition.js";

function monthly() {
  return schema({
    tables: [
      table(
        "audit_logs",
        { id: t.integer(), at: t.timestamptz(), body: t.text() },
        {
          primaryKey: ["id", "at"],
          partition: partition({
            by: "range",
            key: "at",
            width: "month",
            timeZone: "UTC",
            origin: "2026-11-01",
            ahead: 2,
          }),
        },
      ),
    ],
  });
}

test("a timestamptz partition on a runtime without Temporal is OKM1932 and names the way out", () => {
  const host = globalThis as { Temporal?: unknown };
  const saved = host.Temporal;
  host.Temporal = undefined;
  let caught: unknown;
  try {
    void monthly().catalog;
  } catch (error) {
    caught = error;
  } finally {
    host.Temporal = saved;
  }
  const refusal = OkmError.from(caught);
  expect(refusal.code).toBe("OKM1932");
  expect(refusal.message).toContain(`(Node ${process.version})`);
  expect(refusal.fix.summary).toContain("Node 26 or newer");
  expect(refusal.fix.summary).toContain("Bun 1.4 or newer");
  expect(refusal.fix.summary).toContain("temporal-polyfill");
  expect(refusal.fix.summary).toContain("okmodel.config.ts");
});

test("the same partition compiles when Temporal is present", () => {
  expect(typeof (globalThis as { Temporal?: unknown }).Temporal).toBe("object");
  expect(monthly().catalog.objects.length).toBeGreaterThan(0);
});
