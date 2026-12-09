/**
 * Pull of a table whose key lists hold the tenant key.
 *
 * `rlsTenancy` keeps the author's `primaryKey`, `unique`, and foreign key order when a list already
 * holds the key, and adds the key last (first in a unique) when it does not. Pull removed the key
 * from the list at any position, so a key in the middle came back at the end and `check` planned to
 * drop and recreate the primary key (OKM1520). Each test is the closed loop with rows in the table, and then reads what the pulled
 * project holds: the full list in the author's order, and no tenant column in the columns.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Strategy = "rlsTenancy" | "columnTenancy" | "compositeTenancy";

type Shape = {
  /** Columns beside the tenant key, as `table()` source. */
  readonly columns: string;
  /** The `primaryKey` list the author wrote. */
  readonly primaryKey: readonly string[];
  /** Extra `table()` options, such as `partition`. */
  readonly options?: string;
  /** Rows for the first apply, as `(values)` for the `insert` columns. */
  readonly insert: string;
  readonly rows: readonly string[];
};

const PLAIN_COLUMNS = `id: t.integer(), region: t.text()`;
const PLAIN_ROWS = [`(1, 'eu', 7)`, `(2, 'us', 7)`, `(1, 'eu', 8)`];

function shape(primaryKey: readonly string[]): Shape {
  return {
    columns: PLAIN_COLUMNS,
    primaryKey,
    insert: `id, region, "orgId"`,
    rows: PLAIN_ROWS,
  };
}

function keyText(strategy: Strategy): string {
  if (strategy === "rlsTenancy") return `rlsTenancy({ key: "orgId", type: "bigint" })`;
  if (strategy === "columnTenancy") return `columnTenancy({ key: "orgId", type: "bigint" })`;
  return `compositeTenancy({ key: ["orgId", "workspaceId"], type: "bigint" })`;
}

/** The schema module: `memberships`, written by the author, with a `note` column once evolved. */
function program(strategy: Strategy, item: Shape, evolved: boolean): string {
  const list = item.primaryKey.map((name) => JSON.stringify(name)).join(", ");
  return `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";
import { ${strategy} } from "okmodel/tenancy";

const memberships = table(
  "memberships",
  { ${item.columns}${evolved ? ", note: t.text().nullable()" : ""} },
  { primaryKey: [${list}]${item.options === undefined ? "" : `, ${item.options}`} },
);

export default schema({ tables: [memberships], tenancy: ${keyText(strategy)} });
`;
}

/** The closed loop with rows in the table, then the pulled `memberships` source. */
async function loop(strategy: Strategy, item: Shape): Promise<string> {
  const database = await createIsolatedDatabase();
  try {
    const outcome = await closedLoop(program(strategy, item, false), database.url, {
      evolve: {
        next: program(strategy, item, true),
        seed: [`insert into memberships (${item.insert}) values ${item.rows.join(", ")}`],
      },
    });
    if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    const file = Object.entries(outcome.pulled).find(([path]) => /memberships/.test(path));
    if (file === undefined)
      throw new Error(`no memberships file in ${Object.keys(outcome.pulled).join(", ")}`);
    const sql = openPostgres(database.url);
    try {
      const rows = await sql.unsafe<{ n: string }[]>(`select count(*)::text as n from memberships`);
      expect(rows[0]?.n).toBe(String(item.rows.length));
    } finally {
      await sql.end({ timeout: 5 });
    }
    return file[1];
  } finally {
    await database.close();
  }
}

/** What the author wrote is what the pulled table holds: the list, in order, and no tenant column. */
function holds(source: string, list: readonly string[]): void {
  expect(source).toContain(`primaryKey: [${list.map((name) => JSON.stringify(name)).join(", ")}]`);
  expect(source).not.toMatch(/\borgId:/);
}

postgresTest(
  gate,
  "rlsTenancy: the tenant key first in the primary key list is pulled in that order",
  async () => {
    const list = ["orgId", "id", "region"];
    holds(await loop("rlsTenancy", shape(list)), list);
  },
  240_000,
);

postgresTest(
  gate,
  "rlsTenancy: the tenant key in the middle of the primary key list is pulled in that order",
  async () => {
    const list = ["id", "orgId", "region"];
    holds(await loop("rlsTenancy", shape(list)), list);
  },
  240_000,
);

postgresTest(
  gate,
  "rlsTenancy: the tenant key last in the primary key list is the key tenancy appends, so the list leaves it out",
  async () => {
    holds(await loop("rlsTenancy", shape(["id", "region", "orgId"])), ["id", "region"]);
  },
  240_000,
);

postgresTest(
  gate,
  "rlsTenancy: the tenant key as the only primary key column passes check",
  async () => {
    const source = await loop("rlsTenancy", {
      columns: PLAIN_COLUMNS,
      primaryKey: ["orgId"],
      insert: `id, region, "orgId"`,
      rows: [`(1, 'eu', 7)`, `(2, 'us', 8)`],
    });
    expect(source).not.toMatch(/\borgId:/);
  },
  240_000,
);

postgresTest(
  gate,
  "rlsTenancy: a hash-partitioned table with the tenant key in the middle of the key is pulled in that order",
  async () => {
    const list = ["id", "orgId", "region"];
    const source = await loop("rlsTenancy", {
      ...shape(list),
      options: `partition: partition({ by: "hash", key: "orgId", modulus: 4 })`,
    });
    holds(source, list);
    expect(source).toContain(`by: "hash"`);
  },
  240_000,
);

postgresTest(
  gate,
  "rlsTenancy: a list-partitioned table with the tenant key in the middle of the key is pulled in that order",
  async () => {
    const list = ["id", "orgId", "region"];
    const source = await loop("rlsTenancy", {
      ...shape(list),
      options: `partition: partition({ by: "list", key: "region" }), partitions: { eu: { in: ["eu", "uk"] }, rest: { default: true } }`,
    });
    holds(source, list);
    expect(source).toContain(`by: "list"`);
  },
  240_000,
);

postgresTest(
  gate,
  "rlsTenancy: an identity id beside the tenant key in the middle of the key keeps its sequence",
  async () => {
    const list = ["id", "orgId", "region"];
    const source = await loop("rlsTenancy", {
      columns: `id: t.identity(), region: t.text()`,
      primaryKey: list,
      insert: `region, "orgId"`,
      rows: [`('eu', 7)`, `('us', 7)`, `('eu', 8)`],
    });
    holds(source, list);
    expect(source).toContain("id: t.identity()");
  },
  240_000,
);

postgresTest(
  gate,
  "rlsTenancy: an identity id that is the key beside the tenant key comes back as t.identity() with no list",
  async () => {
    const source = await loop("rlsTenancy", {
      columns: `id: t.identity(), region: t.text()`,
      primaryKey: ["id", "orgId"],
      insert: `region, "orgId"`,
      rows: [`('eu', 7)`, `('us', 7)`],
    });
    expect(source).toContain("id: t.identity()");
    expect(source).not.toContain("primaryKey:");
    expect(source).not.toMatch(/\borgId:/);
  },
  240_000,
);

postgresTest(
  gate,
  "columnTenancy: a tenant key in the middle of the key is not recognized and stays in the columns",
  async () => {
    const source = await loop("columnTenancy", shape(["id", "orgId", "region"]));
    expect(source).toMatch(/\borgId:/);
    expect(source).toContain(`primaryKey: ["id", "orgId", "region"]`);
  },
  240_000,
);

postgresTest(
  gate,
  "compositeTenancy: tenant keys in the middle of the key are not recognized and stay in the columns",
  async () => {
    const source = await loop("compositeTenancy", {
      columns: PLAIN_COLUMNS,
      primaryKey: ["id", "orgId", "workspaceId", "region"],
      insert: `id, region, "orgId", "workspaceId"`,
      rows: [`(1, 'eu', 7, 1)`, `(2, 'us', 7, 2)`],
    });
    expect(source).toMatch(/\borgId:/);
    expect(source).toContain(`primaryKey: ["id", "orgId", "workspaceId", "region"]`);
  },
  240_000,
);

postgresTest(
  gate,
  "rlsTenancy: a unique with the tenant key in the middle is pulled in that order",
  async () => {
    const source = await loop("rlsTenancy", {
      ...shape(["id", "orgId", "region"]),
      options: `unique: { byRegion: ["region", "orgId", "id"] }`,
    });
    expect(source).toContain(`["region", "orgId", "id"]`);
  },
  240_000,
);

postgresTest(
  gate,
  "rlsTenancy: a unique with the tenant key first is pulled without it and passes check",
  async () => {
    const source = await loop("rlsTenancy", {
      ...shape(["id", "orgId", "region"]),
      options: `unique: { byRegion: ["orgId", "region", "id"] }`,
    });
    expect(source).toContain(`["region", "id"]`);
  },
  240_000,
);

/** `notes` points at `memberships` with the key where `fk` puts it in both lists. */
async function notesPointAtMemberships(
  fk: string,
): Promise<{ readonly notes: string; readonly report: string }> {
  const database = await createIsolatedDatabase();
  try {
    const outcome = await closedLoop(
      `import { schema, table, t } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";

const memberships = table(
  "memberships",
  { id: t.integer(), region: t.text() },
  { primaryKey: ["id", "orgId", "region"] },
);

const notes = table(
  "notes",
  { id: t.identity(), mid: t.integer(), mregion: t.text() },
  { foreignKeys: () => ({ notes_m: ${fk} }) },
);

export default schema({ tables: [memberships, notes], tenancy: rlsTenancy({ key: "orgId", type: "bigint" }) });
`,
      database.url,
      {
        evolve: {
          seed: [
            `insert into memberships (id, region, "orgId") values (1, 'eu', 7)`,
            `insert into notes (mid, mregion, "orgId") values (1, 'eu', 7)`,
          ],
          next: `import { schema, table, t } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";

const memberships = table(
  "memberships",
  { id: t.integer(), region: t.text() },
  { primaryKey: ["id", "orgId", "region"] },
);

const notes = table(
  "notes",
  { id: t.identity(), mid: t.integer(), mregion: t.text(), note: t.text().nullable() },
  { foreignKeys: () => ({ notes_m: ${fk} }) },
);

export default schema({ tables: [memberships, notes], tenancy: rlsTenancy({ key: "orgId", type: "bigint" }) });
`,
        },
      },
    );
    if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    return {
      notes: outcome.pulled["tables/notes.ts"] ?? "",
      report: outcome.outputs["pull"] ?? "",
    };
  } finally {
    await database.close();
  }
}

postgresTest(
  gate,
  "rlsTenancy: a foreign key with the tenant key in the middle is listed as not pulled, and the pulled project passes check",
  async () => {
    const { notes, report } = await notesPointAtMemberships(
      `{ columns: ["mid", "orgId", "mregion"], references: { table: "memberships", columns: ["id", "orgId", "region"] } }`,
    );
    expect(report).toContain("notes.notes_m");
    expect(notes).not.toContain("foreignKeys");
  },
  240_000,
);

postgresTest(
  gate,
  "rlsTenancy: a foreign key with the tenant key last, to a primary key with the key in the middle, is pulled",
  async () => {
    const { notes, report } = await notesPointAtMemberships(
      `{ columns: ["mid", "mregion", "orgId"], references: { table: "memberships", columns: ["id", "region", "orgId"] } }`,
    );
    expect(report).not.toContain("notes.notes_m");
    expect(notes).toContain(`columns: ["mid", "mregion", "orgId"]`);
  },
  240_000,
);
