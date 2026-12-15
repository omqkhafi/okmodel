/**
 * The numeric forms `sanitizeSql` redacts are the forms PostgreSQL parses.
 *
 * Each form runs as `select (<literal>)`. PostgreSQL 15 rejects the prefix
 * and underscore spellings, so those are skipped on that major. PostgreSQL 16
 * and later run every form.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgres } from "../packages/harness/src/postgres.js";
import { sampleNumericForms } from "./sanitize-numeric-forms.js";

const gate = await loadPostgresGate();

/** Integer spellings whose decimal text is fixed. */
const INTEGERS: readonly (readonly [string, string])[] = [
  ["0x9876F", "624495"],
  ["0o7654321", "2054353"],
  ["0b1011011101", "733"],
  ["1_234_567", "1234567"],
  ["0x_98_76", "39030"],
  ["0XFF", "255"],
  ["0O77", "63"],
  ["0B_101", "5"],
  ["0xE10", "3600"],
];

postgresTest(gate, "generated numeric forms are PostgreSQL numeric literals", async () => {
  await withPostgres(async (sql) => {
    const [version] = await sql<{ n: string }[]>`select current_setting('server_version_num') as n`;
    const major = Math.floor(Number(version?.n ?? "0") / 10_000);
    expect(major).toBeGreaterThanOrEqual(15);
    const expected = new Map(INTEGERS);
    let ran = 0;
    for (const form of sampleNumericForms()) {
      if (major < 16 && form.addedIn16) continue;
      const rows = await sql.unsafe<{ v: string }[]>(`select (${form.literal})::text as v`);
      expect(rows).toHaveLength(1);
      const value = rows[0]?.v;
      if (typeof value !== "string") throw new Error(`${form.literal} did not return text`);
      expect(value.length).toBeGreaterThan(0);
      const pinned = expected.get(form.literal);
      if (pinned !== undefined) expect(value).toBe(pinned);
      ran += 1;
    }
    expect(ran).toBeGreaterThan(0);
  });
});
