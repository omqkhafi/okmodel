/**
 * One word, one meaning (`decision:one-word-one-meaning`).
 *
 * The duration parser, the refusal of each renamed key, and the catalog fields
 * that stay so a plan hash does not move.
 */

import { expect, test } from "bun:test";

import { withClient } from "../packages/harness/src/client-matrix.js";

import { OkmError } from "../src/contracts/error.js";
import { parseDuration } from "../src/contracts/option.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { extension } from "../src/dialects/pg/ext/index.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import { partition } from "../src/dialects/pg/partition.js";
import { watch } from "../src/runtime/pg/watch.js";
import { sequence } from "../src/dialects/pg/seq/index.js";
import { materializedView, view } from "../src/dialects/pg/view/index.js";
import { sql } from "../src/dialects/pg/table.js";
import { parseCli } from "../src/tooling/cli/parse.js";
import { checkConfig } from "../src/tooling/migrate/config-check.js";

function refused(run: () => unknown): OkmError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected OKM1120");
}

test("parseDuration accepts milliseconds and digits with one unit", () => {
  expect(parseDuration(0)).toBe(0);
  expect(parseDuration(1_500)).toBe(1_500);
  expect(parseDuration(1.5)).toBe(1.5);
  expect(parseDuration("30s")).toBe(30_000);
  expect(parseDuration("500ms")).toBe(500);
  expect(parseDuration("2m")).toBe(120_000);
  expect(parseDuration("1h")).toBe(3_600_000);
  expect(parseDuration("1d")).toBe(86_400_000);
  expect(parseDuration("0s")).toBe(0);
});

test("parseDuration refuses fractions, signs, spaces, bare digits, and overflow", () => {
  for (const value of [
    "1.5s",
    "-1s",
    " 5s",
    "5s ",
    "5",
    "5 seconds",
    "5S",
    "",
    "ms",
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    "9007199254740992s",
  ]) {
    expect(parseDuration(value)).toBeUndefined();
  }
});

test("CLI lock and statement timeouts use the duration grammar", () => {
  const parsed = parseCli([
    "migrate",
    "apply",
    "--lock-timeout",
    "30s",
    "--statement-timeout",
    "2m",
  ]);
  expect(parsed.lockTimeoutMs).toBe(30_000);
  expect(parsed.statementTimeoutMs).toBe(120_000);
  const bare = parseCli(["migrate", "apply", "--lock-timeout", "500", "--lock-wait", "0"]);
  expect(bare.lockTimeoutMs).toBe(500);
  expect(bare.lockWaitMs).toBe(0);
  const error = refused(() => parseCli(["migrate", "apply", "--lock-timeout", "1.5s"]));
  expect(error.code).toBe("OKM1895");
  expect(error.message).toContain("--lock-timeout");
});

test("a renamed partition, sequence, table, and routine key is OKM1120", () => {
  const range = refused(() =>
    partition({
      by: "range",
      key: "at",
      every: "month",
      from: "2026-01-01",
      ahead: 1,
    } as never),
  );
  expect(range.code).toBe("OKM1120");
  expect(range.message).toContain("`every`");
  expect(range.fix?.summary).toContain("`width`");
  const hash = refused(() => partition({ by: "hash", key: "id", count: 4 } as never));
  expect(hash.fix?.summary).toContain("`modulus`");
  const zone = refused(() => sequence("year_no", { reset: "year", at: "UTC" } as never));
  expect(zone.message).toContain("`at`");
  expect(zone.fix?.summary).toContain("`timeZone`");
  const column = refused(() =>
    sequence("year_no", { reset: "year" }).column({ by: "issued" } as never),
  );
  expect(column.fix?.summary).toContain("`resetBy`");
  const rows = refused(() =>
    table("roles", { code: t.text().primaryKey() }, {
      reference: { key: "code", rows: [] },
    } as never),
  );
  expect(rows.message).toContain("`reference`");
  expect(rows.fix?.summary).toContain("`requiredRows`");
  const routine = refused(() =>
    fn("answer", {
      schema: "app",
      language: "sql",
      returns: t.integer(),
      body: sql`select 1`,
    } as never),
  );
  expect(routine.fix?.summary).toContain("`namespace`");
  const ext = refused(() => extension("citext", { schema: "ext" } as never));
  expect(ext.fix?.summary).toContain("`namespace`");
  const listed = refused(() =>
    (view as (name: string, options: object, build: () => unknown) => unknown)(
      "open",
      { tables: [table("orders", { id: t.integer() })], schema: "app" },
      () => undefined,
    ),
  );
  expect(listed.fix?.summary).toContain("`namespace`");
  const mat = refused(() =>
    (materializedView as (name: string, options: object, build: () => unknown) => unknown)(
      "open",
      { tables: [table("orders", { id: t.integer() })], schema: "app" },
      () => undefined,
    ),
  );
  expect(mat.message).toContain("materializedView()");
  const config = refused(() => checkConfig({ backfill: { pauseMs: 50 } }));
  expect(config.fix?.summary).toContain("`pause`");
});

test("until's two arguments and stream batch are OKM1120", async () => {
  const app = schema({
    tables: [table("orders", { id: t.integer().primaryKey() }, { watch: watch() })],
  });
  await withClient("PGlite", app, async (db) => {
    const orders = (
      db as {
        orders: {
          until(...args: unknown[]): Promise<unknown>;
          find(options: object): { stream(options: object): AsyncIterable<unknown> };
        };
      }
    ).orders;
    const untilError = await orders.until({ where: { id: 1 } }, { timeout: "1s" }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(untilError).toBeInstanceOf(OkmError);
    expect((untilError as OkmError).fix?.summary).toContain("until({ query:");
    const streamError = await (async () => {
      try {
        for await (const _row of orders.find({ limit: 1 }).stream({ batch: 2 } as never)) {
          void _row;
        }
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(streamError).toBeInstanceOf(OkmError);
    expect((streamError as OkmError).fix?.summary).toContain("`size`");
  });
});

test("authoring names compile to the catalog fields a plan already hashes", () => {
  const app = schema({
    tables: [
      table(
        "events",
        { id: t.integer(), at: t.timestamptz() },
        {
          primaryKey: ["id", "at"],
          partition: partition({
            by: "range",
            key: "at",
            width: "month",
            timeZone: "UTC",
            origin: "2026-01-01",
            ahead: 1,
            // oxlint-disable-next-line unicorn/no-thenable -- retain.then names the action, not a thenable
            retain: { for: "13 months", then: "detach" },
          }),
        },
      ),
      table(
        "tenants",
        { id: t.integer(), tenantId: t.integer() },
        {
          primaryKey: ["id", "tenantId"],
          partition: partition({ by: "hash", key: "tenantId", modulus: 4 }),
        },
      ),
    ],
  });
  const text = JSON.stringify(app.catalog);
  expect(text).toContain('"every":"month"');
  expect(text).toContain('"from":"2026-01-01"');
  expect(text).toContain('"at":"UTC"');
  expect(text).toContain('"keepFor":"13 months"');
  expect(text).toContain('"keepThen":"detach"');
  expect(text).toContain('"count":4');
  expect(text).toContain('"modulus":4');
  expect(text).not.toContain('"width"');
  expect(text).not.toContain('"retain"');
});
