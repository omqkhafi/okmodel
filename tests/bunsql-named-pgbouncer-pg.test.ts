/**
 * `prepared: named()` behind PgBouncer in transaction mode.
 *
 * PgBouncer 1.21 and newer tracks protocol-level prepared statements when
 * `max_prepared_statements` is above 0. With 0 it does not, and a second
 * client's statement name collides with the first's. The test runs the real
 * pooler from a container in front of a fresh database.
 */

import { expect, spyOn } from "bun:test";

import { openNamed } from "../packages/harness/src/bun-named.js";
import { PGBOUNCER_IMAGES, startPgbouncer } from "../packages/harness/src/pgbouncer.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { t, schema, table } from "../src/dialects/pg/index.js";
import { named } from "../src/runtime/pg/named.js";

const gate = await loadPostgresGate();
const app = schema({
  casing: "snake",
  tables: [table("kv", { id: t.text().primaryKey(), note: t.text().nullable() })],
});

type Kv = {
  insert(row: unknown): Promise<unknown>;
  one(query: unknown): Promise<{ note: string } | null>;
};

/** 40 inserts, then 60 reads at once from a pool of three through the pooler. */
async function through(version: keyof typeof PGBOUNCER_IMAGES, maxPrepared: number, port: number) {
  const pooler = await startPgbouncer(version, maxPrepared, port, primaryUrl());
  try {
    const b = await openNamed(
      app,
      { max: 3, prepared: named({ max: 3 }) },
      {
        fresh: true,
        route(url) {
          const routed = new URL(url);
          routed.port = String(port);
          return routed.toString();
        },
      },
    );
    try {
      const kv = (b.db as unknown as { kv: Kv }).kv;
      for (let i = 0; i < 40; i += 1)
        await kv.insert({ id: `k${String(i)}`, note: `n${String(i)}` });
      const rows = await Promise.all(
        Array.from({ length: 60 }, (_, i) => kv.one({ where: { id: `k${String(i % 40)}` } })),
      );
      return { rows, report: await b.db.statements() };
    } finally {
      await b.close();
    }
  } finally {
    await pooler.stop();
  }
}

const expected = Array.from({ length: 60 }, (_, i) => ({
  id: `k${String(i % 40)}`,
  note: `n${String(i % 40)}`,
}));

for (const [version, port] of [
  ["1.26", 65041],
  ["1.22", 65042],
] as const) {
  postgresTest(
    gate,
    `PgBouncer ${version} with max_prepared_statements 200 runs named calls and answers every read`,
    async () => {
      const { rows, report } = await through(version, 200, port);
      expect(rows).toEqual(expected);
      expect(report.breaker).toBe("closed");
      expect(report.routed.fallback).toBe(0);
      expect(report.routed.named).toBeGreaterThan(0);
    },
    120_000,
  );
}

postgresTest(
  gate,
  "PgBouncer 1.26 with max_prepared_statements 0 answers every read, warns once, and turns named off",
  async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { rows, report } = await through("1.26", 0, 65043);
      expect(rows).toEqual(expected);
      expect(report.breaker).toBe("open");
      expect(report.routed.fallback).toBeGreaterThan(0);
      const lines = warn.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("42P05"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("max_prepared_statements");
    } finally {
      warn.mockRestore();
    }
  },
  120_000,
);
