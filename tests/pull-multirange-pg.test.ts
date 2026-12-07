/**
 * A multirange view column is pulled with the multirange builder.
 *
 * `okm pull` wrote every view column it had no builder for as `t.text()`, so a
 * view over `range_agg` came back declared `taken:text` and `okm check` on the
 * pulled project gave OKM1020 "declares taken:text and the database has
 * taken|tstzmultirange". Each test reads a view over one range family from a
 * real server, looks at the pulled source, and checks the pulled project.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withPulledProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** Pulls a view whose one column is `range_agg` over `rangeType`, and returns the pulled schema. */
async function pulledView(rangeType: string, setup = ""): Promise<string> {
  const database = await createIsolatedDatabase();
  const client = openPostgres(database.url);
  try {
    await client.unsafe(
      `${setup}
       create table spans (id integer primary key, resource_id integer not null, during ${rangeType} not null);
       create view busy as select resource_id, range_agg(during) as taken from spans group by resource_id;`,
    );
    return await withPulledProject(database.url, async (project) => {
      expect(project.pull.status, project.pull.out).toBe(0);
      const check = await project.run(["check"]);
      expect(check.status, check.out).toBe(0);
      expect(check.out).not.toContain("OKM1020");
      // The pull formats the files when oxfmt is on the PATH, so compare without line breaks.
      return (project.pull.files["schema.ts"] ?? "").replace(/\s+/g, " ");
    });
  } finally {
    await client.end({ timeout: 5 });
    await database.close();
  }
}

postgresTest(
  gate,
  "pull writes an int4multirange view column as t.int4multirange()",
  async () => {
    expect(await pulledView("int4range")).toContain(
      'name: "taken", type: t.int4multirange().nullable()',
    );
  },
  120_000,
);

postgresTest(
  gate,
  "pull writes an int8multirange view column as t.int8multirange()",
  async () => {
    expect(await pulledView("int8range")).toContain(
      'name: "taken", type: t.int8multirange().nullable()',
    );
  },
  120_000,
);

postgresTest(
  gate,
  "pull writes a nummultirange view column as t.nummultirange()",
  async () => {
    expect(await pulledView("numrange")).toContain(
      'name: "taken", type: t.nummultirange().nullable()',
    );
  },
  120_000,
);

postgresTest(
  gate,
  "pull writes a datemultirange view column as t.datemultirange()",
  async () => {
    expect(await pulledView("daterange")).toContain(
      'name: "taken", type: t.datemultirange().nullable()',
    );
  },
  120_000,
);

postgresTest(
  gate,
  "pull writes a tstzmultirange view column as t.tstzmultirange()",
  async () => {
    expect(await pulledView("tstzrange")).toContain(
      'name: "taken", type: t.tstzmultirange().nullable()',
    );
  },
  120_000,
);

postgresTest(
  gate,
  "pull writes the multirange of a custom range type as rangeType(...).multi()",
  async () => {
    const schema = await pulledView("intspan", "create type intspan as range (subtype = int4);");
    expect(schema).toContain('rangeType("intspan"');
    expect(schema).toContain(".multi().nullable()");
  },
  120_000,
);
