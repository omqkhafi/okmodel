/**
 * A numeric default spelled as a quoted literal is the default the server stores.
 *
 * `.default(sql\`'0'\`)` on a numeric column printed back as `'0'::numeric`, and `okm check`
 * saw a difference between the two spellings. Defaults compare as the server prints them.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { closedLoop } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** Runs the closed loop on one column declaration. */
async function loopOn(column: string): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    const outcome = await closedLoop(
      `import { schema, sql, table, t } from "okmodel/pg";
export default schema({ tables: [table("items", { id: t.identity(), ${column} })] });`,
      database.url,
    );
    expect(
      outcome.kind,
      outcome.kind === "failed" ? `${outcome.step}: ${outcome.detail}` : "",
    ).toBe("passed");
  } finally {
    await database.close();
  }
}

postgresTest(
  gate,
  "a numeric(12, 2) default of '0' passes the closed loop",
  async () => {
    await loopOn(`total: t.numeric(12, 2).default(sql\`'0'\`)`);
  },
  120_000,
);

postgresTest(
  gate,
  "a numeric(12, 2) default of 0 passes the closed loop",
  async () => {
    await loopOn(`total: t.numeric(12, 2).default(sql\`0\`)`);
  },
  120_000,
);

postgresTest(
  gate,
  "a numeric default of '1.50' passes the closed loop",
  async () => {
    await loopOn(`price: t.numeric(12, 2).default(sql\`'1.50'\`)`);
  },
  120_000,
);

postgresTest(
  gate,
  "an integer default of '7' and a text default of 'x' pass the closed loop",
  async () => {
    await loopOn(`n: t.integer().default(sql\`'7'\`), s: t.text().default(sql\`'x'\`)`);
  },
  120_000,
);
