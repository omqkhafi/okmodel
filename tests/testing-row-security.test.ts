/**
 * `testing()` stores the row-security flags a real apply stores, on PGlite (item 3).
 *
 * The expected flags are the ones `okm migrate apply` leaves on a real server. The
 * parity with that apply is proved on PostgreSQL in `testing-row-security-pg.test.ts`.
 * Here each variant of `row-security-fixtures.ts` is opened through `testing()` and
 * the stored flags are read back, and a row a policy hides is not returned to a role
 * without `BYPASSRLS`.
 */

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { open } from "../src/adapters/pg/pglite.js";
import { OkmError } from "../src/contracts/error.js";
import { testing } from "../src/tooling/testing/index.js";
import {
  programFor,
  ROW_SECURITY_VARIANTS,
  rowSecurityFlags,
  visibleTitles,
  type RowSecurityVariant,
} from "./row-security-fixtures.js";

const dir = mkdtempSync(join(tmpdir(), "okm-testing-rls-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let written = 0;

/** Writes the variant's program to a module and imports its schema. */
async function load(variant: RowSecurityVariant): Promise<Parameters<typeof testing>[1]["schema"]> {
  written += 1;
  const path = join(dir, `schema-${String(written)}.ts`);
  writeFileSync(path, programFor(variant));
  return ((await import(path)) as { default: Parameters<typeof testing>[1]["schema"] }).default;
}

for (const variant of ROW_SECURITY_VARIANTS) {
  test(`testing() stores the flags a real apply stores: ${variant.title}`, async () => {
    const pool = await open();
    const harness = await testing(pool, { schema: await load(variant) });
    try {
      expect(await rowSecurityFlags(pool)).toEqual(variant.expected);
    } finally {
      await harness.close();
    }
  });
}

test("a row a policy hides is invisible to a role without BYPASSRLS through testing()", async () => {
  const variant = ROW_SECURITY_VARIANTS.find(
    (item) => item.title === "policies without rlsTenancy",
  );
  if (variant === undefined) throw new OkmError("invalid", "The fixture variant is missing.");
  const pool = await open();
  const harness = await testing(pool, { schema: await load(variant) });
  try {
    await pool.execute(
      "insert into notes (id, title, hidden) values (gen_random_uuid(), 'shown', false), (gen_random_uuid(), 'secret', true)",
    );
    expect(await visibleTitles(pool)).toEqual(["shown"]);
  } finally {
    await harness.close();
  }
});
