/**
 * A custom range type is pulled for every subtype family, and the pulled project checks ok.
 *
 * A range over `float8` failed the pull scratch replay with `type "double precision" does not
 * exist`: the subtype was written as the catalog's printed name, not as a type the statement can run.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withPulledProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** Pulls a table with a custom range column, then checks the pulled project and its multirange view. */
async function pulledRange(subtype: string): Promise<string> {
  const database = await createIsolatedDatabase();
  const client = openPostgres(database.url);
  try {
    await client.unsafe(`
      create type span as range (subtype = ${subtype});
      create table spans (id integer primary key, during span not null);
      create view merged as select range_agg(during) as taken from spans;
    `);
    return await withPulledProject(database.url, async (project) => {
      expect(project.pull.status, project.pull.out).toBe(0);
      const check = await project.run(["check"]);
      expect(check.status, check.out).toBe(0);
      const files = Object.values(project.pull.files).join("\n").replace(/\s+/g, " ");
      expect(files).toContain('rangeType("span"');
      return files;
    });
  } finally {
    await client.end({ timeout: 5 });
    await database.close();
  }
}

postgresTest(
  gate,
  "pull keeps a custom range over int4",
  async () => {
    expect(await pulledRange("int4")).toContain("t.integer()");
  },
  120_000,
);

postgresTest(
  gate,
  "pull keeps a custom range over int8",
  async () => {
    expect(await pulledRange("int8")).toContain("t.bigint()");
  },
  120_000,
);

postgresTest(
  gate,
  "pull keeps a custom range over numeric",
  async () => {
    expect(await pulledRange("numeric")).toContain("t.numeric()");
  },
  120_000,
);

postgresTest(
  gate,
  "pull keeps a custom range over float8",
  async () => {
    expect(await pulledRange("float8")).toContain("t.double()");
  },
  120_000,
);

postgresTest(
  gate,
  "pull keeps a custom range over date",
  async () => {
    expect(await pulledRange("date")).toContain("t.date()");
  },
  120_000,
);

postgresTest(
  gate,
  "pull keeps a custom range over timestamptz",
  async () => {
    expect(await pulledRange("timestamptz")).toContain("t.timestamptz()");
  },
  120_000,
);

postgresTest(
  gate,
  "pull keeps a custom range over text",
  async () => {
    expect(await pulledRange("text")).toContain("t.text()");
  },
  120_000,
);
