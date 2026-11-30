/**
 * A migration may take PUBLIC off a table it creates, and nothing else needs no flag.
 *
 * The counter table of a scoped `sequence()` is created and revoked from PUBLIC in one
 * migration, and `okm push` of that schema asked for `--allow-protected` (OKM1850).
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { assertPublicGrant, createdBefore } from "../src/tooling/migrate/runner.js";
import type { PlanStep } from "../src/tooling/migrate/plan.js";

const REVOKE = 'revoke all on table "public"."okm_ctr_doc_no" from public';

function unit(...sql: string[]): Parameters<typeof createdBefore>[0] {
  return {
    migrationId: "0001_init",
    catalogHash: "h",
    finishes: true,
    transactional: true,
    steps: sql.map((text, index) => ({ index, step: { sql: text } as PlanStep })),
  };
}

function refused(run: () => void): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof OkmError ? error.code : String(error);
  }
  return undefined;
}

test("a revoke from PUBLIC on a table an earlier step created needs no flag", () => {
  const steps = unit('create table "public"."okm_ctr_doc_no" (id int)', REVOKE);
  const created = createdBefore(steps, steps.steps[1] as never);
  expect(refused(() => assertPublicGrant(REVOKE, false, created))).toBeUndefined();
});

test("a revoke from PUBLIC on a table that already exists is OKM1850", () => {
  const steps = unit('create table "public"."other" (id int)', REVOKE);
  const created = createdBefore(steps, steps.steps[1] as never);
  expect(refused(() => assertPublicGrant(REVOKE, false, created))).toBe("OKM1850");
});

test("a grant to PUBLIC on a table the migration created is still OKM1850", () => {
  const grant = 'grant select on table "public"."okm_ctr_doc_no" to public';
  const steps = unit('create table "public"."okm_ctr_doc_no" (id int)', grant);
  const created = createdBefore(steps, steps.steps[1] as never);
  expect(refused(() => assertPublicGrant(grant, false, created))).toBe("OKM1850");
});

test("--allow-protected passes any PUBLIC statement", () => {
  expect(refused(() => assertPublicGrant(REVOKE, true))).toBeUndefined();
});
