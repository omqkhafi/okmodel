/**
 * A preset name is checked against the handle its table really has, when `connect` runs.
 *
 * `until` clashes on a table with `watch()`, `move` on a sortable table, `archive` on an archivable
 * one. A name no member of the handle uses stays free: `move` on a table that is not sortable. Every
 * case connects to the Postgres topology.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { watch } from "../src/runtime/pg/watch.js";
import { archivable, sortable, trait } from "../src/runtime/traits/index.js";

const gate = await loadPostgresGate();

const columns = { id: t.integer().primaryKey(), title: t.text() };
const mine = (q: { where(filter: object): unknown }) => q.where({ title: "mine" });

type Opened = ReturnType<typeof schema>;

/** Connects the schema and returns what `connected` settled with. */
async function connected(app: Opened): Promise<unknown> {
  let failure: unknown;
  await withPostgresSchema(async (sql, schemaName) => {
    for (const statement of renderCatalog(app.catalog, schemaName)) await sql.unsafe(statement);
    const db = connect(primaryUrl(), { schema: app, searchPath: schemaName, max: 1 });
    try {
      await db.connected;
    } catch (error) {
      failure = error;
    } finally {
      await db.close();
    }
  });
  return failure;
}

function refusal(failure: unknown): OkmError {
  expect(failure).toBeInstanceOf(OkmError);
  const error = failure as OkmError;
  expect(error.code).toBe("OKM1040");
  return error;
}

postgresTest(gate, "a preset named until is refused on a table with watch()", async () => {
  const app = schema({
    tables: [
      table("jobs", columns, {
        watch: watch({ notify: false }),
        presets: { until: mine } as never,
      }),
    ],
  });
  const error = refusal(await connected(app));
  expect(error.message).toBe(
    "Preset until on table jobs is already a member of the handle of jobs.",
  );
  expect(error.fix.summary).toContain("Rename the preset until in table jobs.");
});

postgresTest(gate, "a preset named move is refused on a sortable table", async () => {
  const app = schema({
    tables: [table("cards", columns, { traits: [sortable()], presets: { move: mine } as never })],
  });
  const error = refusal(await connected(app));
  expect(error.message).toBe(
    "Preset move on table cards is already a member of the handle of cards.",
  );
});

postgresTest(gate, "a preset named archive is refused on an archivable table", async () => {
  const app = schema({
    tables: [
      table("notes", columns, { traits: [archivable()], presets: { archive: mine } as never }),
    ],
  });
  expect(refusal(await connected(app)).message).toContain("Preset archive on table notes");
});

postgresTest(gate, "a trait preset that clashes names the trait and the table", async () => {
  const marked = trait("marked", { fields: {}, presets: { until: mine } as never });
  const app = schema({
    tables: [table("jobs", columns, { watch: watch({ notify: false }), traits: [marked] })],
  });
  const error = refusal(await connected(app));
  expect(error.message).toBe(
    "Preset until on trait marked is already a member of the handle of jobs.",
  );
  expect(error.fix.summary).toContain("Rename the preset until in trait marked.");
});

postgresTest(gate, "a client method is refused on every table", async () => {
  const app = schema({
    tables: [table("plain", columns, { presets: { find: mine } as never })],
  });
  expect(refusal(await connected(app)).message).toContain("Preset find on table plain");
});

postgresTest(gate, "a name no member of the handle uses stays allowed and runs", async () => {
  const app = schema({
    tables: [
      table("plain", columns, { presets: { move: mine, until: mine, archive: mine } as never }),
    ],
  });
  await withPostgresSchema(async (sql, schemaName) => {
    for (const statement of renderCatalog(app.catalog, schemaName)) await sql.unsafe(statement);
    const db = connect(primaryUrl(), { schema: app, searchPath: schemaName, max: 1 });
    try {
      await db.connected;
      await db.plain.insert([
        { id: 1, title: "mine" },
        { id: 2, title: "theirs" },
      ]);
      const handle = db.plain as unknown as Record<
        string,
        () => { find(o: object): Promise<{ id: number }[]> }
      >;
      for (const name of ["move", "until", "archive"]) {
        const rows = await handle[name]!().find({ limit: 10 });
        expect(rows.map((row) => row.id)).toEqual([1]);
      }
    } finally {
      await db.close();
    }
  });
});

postgresTest(gate, "a preset that is not a function is OKM1120 at connect", async () => {
  const app = schema({
    tables: [table("plain", columns, { presets: { mine: { title: "mine" } } as never })],
  });
  const failure = await connected(app);
  expect(failure).toBeInstanceOf(OkmError);
  const error = failure as OkmError;
  expect(error.code).toBe("OKM1120");
  expect(error.message).toBe("Table plain does not accept a plain object for the preset `mine`.");
  expect(error.fix.summary).toBe("Pass a function, such as (q) => q.where({ ... }).");
});
