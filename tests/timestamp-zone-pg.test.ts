/**
 * `timestamp` to `timestamptz`, and back, store the same instants whatever
 * `TimeZone` the apply session has.
 */

import { expect } from "bun:test";

import { schema, t, table } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { applyTarget } from "../src/tooling/migrate/apply.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

const gate = await loadPostgresGate();
const ZONES = ["Asia/Tokyo", "America/Los_Angeles"] as const;

/** A wall time around a DST change, so a wrong zone cannot match by luck. */
const WALL = ["2024-03-10 02:30:00", "2024-11-03 01:30:00", "2024-07-01 00:00:00"];

function plan(from: "timestamp" | "timestamptz", to: "timestamp" | "timestamptz", name: string) {
  const column = { timestamp: () => t.timestamp(), timestamptz: () => t.timestamptz() };
  return planMigration({
    before: schema({ tables: [table("items", { id: t.integer(), seen: column[from]() })] }).catalog,
    after: schema({ tables: [table("items", { id: t.integer(), seen: column[to]() })] }).catalog,
    name: "zone",
    schema: name,
  });
}

async function applyUnder(
  zone: string,
  schemaName: string,
  steps: ReturnType<typeof plan>["steps"],
): Promise<void> {
  const url = new URL(primaryUrl());
  url.searchParams.set("options", `-c TimeZone=${zone}`);
  await applyTarget({
    url: url.toString(),
    target: schemaName,
    protected: false,
    searchPath: schemaName,
    migrations: [{ id: "0001_zone", catalogHash: "hash-zone", steps }],
  });
}

/** Epoch seconds per row, read in UTC so the reader's zone cannot matter. */
async function stored(
  sql: Parameters<Parameters<typeof withPostgresSchema>[0]>[0],
  expression: string,
): Promise<readonly string[]> {
  const rows = await sql.unsafe(`select ${expression} as v from items order by id`);
  return rows.map((row) => String(row.v));
}

postgresTest(
  gate,
  "timestamp to timestamptz stores the same instants under two session time zones",
  async () => {
    const results: string[][] = [];
    for (const zone of ZONES) {
      await withPostgresSchema(async (sql, schemaName) => {
        await sql.unsafe(`create table items (id integer not null, seen timestamp not null)`);
        for (const [index, wall] of WALL.entries()) {
          await sql.unsafe(`insert into items values (${String(index + 1)}, '${wall}')`);
        }
        const planned = plan("timestamp", "timestamptz", schemaName);
        const change = planned.steps.find((step) => step.kind === "set-column-type");
        expect(change?.sql).toContain(`using "seen" at time zone 'UTC'`);
        expect(change?.sql).toContain("-- Time zone UTC");
        await applyUnder(zone, schemaName, planned.steps);
        results.push([...(await stored(sql, "extract(epoch from seen)::bigint"))]);
      });
    }
    const expected = WALL.map((wall) => String(Date.parse(`${wall.replace(" ", "T")}Z`) / 1000));
    expect(results[0]).toEqual(expected);
    expect(results[1]).toEqual(expected);
  },
  60_000,
);

postgresTest(
  gate,
  "timestamptz to timestamp writes the same wall times under two session time zones",
  async () => {
    const results: string[][] = [];
    for (const zone of ZONES) {
      await withPostgresSchema(async (sql, schemaName) => {
        await sql.unsafe(`create table items (id integer not null, seen timestamptz not null)`);
        for (const [index, wall] of WALL.entries()) {
          await sql.unsafe(`insert into items values (${String(index + 1)}, '${wall}+00')`);
        }
        const planned = plan("timestamptz", "timestamp", schemaName);
        const change = planned.steps.find((step) => step.kind === "set-column-type");
        expect(change?.sql).toContain(`using "seen" at time zone 'UTC'`);
        await applyUnder(zone, schemaName, planned.steps);
        results.push([...(await stored(sql, "seen::text"))]);
      });
    }
    expect(results[0]).toEqual(WALL);
    expect(results[1]).toEqual(WALL);
  },
  60_000,
);
