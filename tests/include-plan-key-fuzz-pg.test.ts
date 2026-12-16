/**
 * A seeded neighbour fuzz for the plan cache: change one option anywhere in a read and the plan
 * of the first read must not answer the second.
 *
 * Each pair is two reads that differ in one option. The second runs on a client that just ran the
 * first, and on a fresh client. The results must be equal, and each must have the shape the read
 * asked for: the selected columns, every include at every depth, no row over its limit. A third
 * of the pairs run on a tenant-scoped client, with the two reads on either tenant.
 *
 * `OKM_FUZZ_SEED` sets the seed (default below), `OKM_FUZZ_PAIRS` the pairs per driver (default
 * 1500), `OKM_FUZZ_ONLY=<n>` replays pair n. A failure prints the seed, the pair, and both reads.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  DRIVERS,
  driverRuns,
  openClient,
  type DriverName,
  type Opened,
} from "../packages/harness/src/client-matrix.js";
import {
  loadPostgresGate,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import { OkmError } from "../src/contracts/error.js";
import { scoped, shapeProblem, type IncludeSpec, type Loose } from "./include-plan-key-cases.js";
import { genQuery, mutate, optionsOf, rng, show, type Query } from "./include-plan-key-gen.js";
import { app, seed, tenantApp, TENANT_A, TENANT_B } from "./include-plan-key-schema.js";

const SEED = Number(process.env.OKM_FUZZ_SEED ?? 20260616);
const PAIRS = Number(process.env.OKM_FUZZ_PAIRS ?? 1500);
const ONLY =
  process.env.OKM_FUZZ_ONLY === undefined ? undefined : Number(process.env.OKM_FUZZ_ONLY);
const TENANTS = [TENANT_A, TENANT_B] as const;

type Outcome = { readonly ok: unknown } | { readonly error: string };

async function run(db: Loose, query: Query): Promise<Outcome> {
  const table = db[query.table];
  const options = optionsOf(query);
  try {
    if (query.op === "find") return { ok: await table.find(options) };
    if (query.op === "one") return { ok: await table.one(options) };
    if (query.op === "page") return { ok: await table.page(options) };
    return { ok: await table.count(options) };
  } catch (error) {
    if (error instanceof OkmError) return { error: `${error.code}: ${error.message}` };
    throw error;
  }
}

/** What the read must look like, whatever its data: columns, includes, limits. */
function shape(query: Query, outcome: Outcome): string | undefined {
  if (!("ok" in outcome) || query.op === "count") return undefined;
  const value = outcome.ok;
  const rows =
    query.op === "page"
      ? (value as { items: Record<string, unknown>[] }).items
      : query.op === "one"
        ? value === null
          ? []
          : [value as Record<string, unknown>]
        : (value as Record<string, unknown>[]);
  return shapeProblem(
    query.table,
    rows,
    query.root.select,
    query.root.include as Readonly<Record<string, IncludeSpec>> | undefined,
    query.table,
    query.tenant === undefined ? [] : ["tenantId"],
  );
}

const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

for (const driver of DRIVERS) {
  describe(`${driver} include plan key fuzz`, () => {
    const skip = !driverRuns(driver) || (driver !== "PGlite" && !gate.run);
    let plain: Opened<typeof app> | undefined;
    let tenanted: Opened<typeof tenantApp> | undefined;

    beforeAll(async () => {
      if (skip) return;
      plain = await openClient(driver as DriverName, app);
      await seed(plain.db as never);
      tenanted = await openClient(driver as DriverName, tenantApp);
      await seed(tenanted.db as never);
    }, 120_000);
    afterAll(async () => {
      await plain?.close();
      await tenanted?.close();
    });

    const it = skip ? test.skip : test;

    it(`${String(PAIRS)} neighbour pairs, seed ${String(SEED)}`, async () => {
      const failures: string[] = [];
      for (let pair = 0; pair < PAIRS; pair += 1) {
        if (ONLY !== undefined && pair !== ONLY) continue;
        const useTenant = pair % 3 === 2;
        const r = rng((SEED ^ Math.imul(pair + 1, 0x9e3779b1)) >>> 0);
        const first = genQuery(r, useTenant);
        const second = mutate(r, first);
        if (useTenant) second.tenant = r.int(2);
        const opened = (useTenant ? tenanted : plain) as Opened<typeof app>;
        const view = async (query: Query, db: object): Promise<Loose> =>
          scoped(db, query.tenant === undefined ? undefined : TENANTS[query.tenant]);
        const warm = await opened.fresh();
        const cold = await opened.fresh();
        try {
          await run(await view(first, warm), first);
          const got = await run(await view(second, warm), second);
          const want = await run(await view(second, cold), second);
          const problem =
            JSON.stringify(got) !== JSON.stringify(want)
              ? "warm client and fresh client disagree"
              : (shape(second, want) ?? shape(second, got));
          if (problem !== undefined) {
            failures.push(
              `pair ${String(pair)} (seed ${String(SEED)}, OKM_FUZZ_ONLY=${String(pair)}): ${problem}\n  first:  ${show(first)}\n  second: ${show(second)}\n  warm:   ${JSON.stringify(got).slice(0, 400)}\n  fresh:  ${JSON.stringify(want).slice(0, 400)}`,
            );
          }
        } finally {
          await warm.close();
          await cold.close();
        }
      }
      expect(
        failures.length === 0
          ? ""
          : `${String(failures.length)} of ${String(PAIRS)} pairs wrong, seed ${String(SEED)}\n${failures.slice(0, 3).join("\n")}`,
      ).toBe("");
    }, 600_000);
  });
}
