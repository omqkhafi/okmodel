/**
 * A table whose relation and column share a name: `find` and `filters().parse` agree.
 *
 * `owners.list` is a text column and `owners.list` is also a relation to `items`. `parse` read the
 * name as the column when it is in `allow`, and `find` read it as the relation, so a `where` that
 * `parse` returned was refused. Now a relation operator (`has`, `none`, `every`) names the relation
 * and any other value names the column, in both. Each variant is a `find` of its own, and then the
 * request form of the same filter through `parse`.
 */

import { expect } from "bun:test";

import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { gt, has, inList, index, many, schema, t, table } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const gate = await loadPostgresGate();

const items = table(
  "items",
  { id: t.identity(), ownerId: t.bigint().references("owners"), name: t.text() },
  { indexes: (columns) => [index(columns.ownerId)] },
);
const owners = table(
  "owners",
  { id: t.identity(), list: t.text() },
  { relations: { list: many("items", "ownerId") } },
);
const app = schema({ tables: [owners, items] });

/** Two owners, `x` with an item called `n`, and `m` with none. */
async function withOwners(
  body: (db: ReturnType<typeof connect<typeof app>>) => Promise<void>,
): Promise<void> {
  await withPostgresSchema(async (sql, name) => {
    for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
    const db = connect(primaryUrl(), { schema: app, searchPath: name, max: 1 });
    try {
      await db.connected;
      const x = await db.owners.insert({ list: "x" });
      await db.owners.insert({ list: "m" });
      await db.items.insert({ ownerId: x.id, name: "n" });
      await body(db);
    } finally {
      await db.close();
    }
  });
}

/** The `list` values of the owners a `where` finds, in order. */
async function found(
  db: ReturnType<typeof connect<typeof app>>,
  where: object,
): Promise<readonly string[]> {
  const rows = await db.owners.find({ where: where as never, orderBy: { list: "asc" }, limit: 10 });
  return rows.map((row) => row.list);
}

type Case = {
  readonly title: string;
  /** The `where` a caller writes. */
  readonly where: object;
  /** The request the same filter is as a request object. */
  readonly request: object;
  readonly allow: Record<string, readonly string[]>;
  readonly relations?: Record<string, readonly string[]>;
  readonly expected: readonly string[];
};

const CASES: readonly Case[] = [
  {
    title: "an equality filter",
    where: { list: "x" },
    request: { list: "x" },
    allow: { list: ["eq"] },
    expected: ["x"],
  },
  {
    title: "an in filter",
    where: { list: inList(["x", "y"]) },
    request: { list: { in: ["x", "y"] } },
    allow: { list: ["in"] },
    expected: ["x"],
  },
  {
    title: "a comparison operator",
    where: { list: gt("n") },
    request: { list: { gt: "n" } },
    allow: { list: ["gt"] },
    expected: ["x"],
  },
  {
    title: "a relation path filter",
    where: { list: has({ name: "n" }) },
    request: { list: { name: "n" } },
    allow: {},
    relations: { list: ["name"] },
    expected: ["x"],
  },
];

for (const item of CASES) {
  postgresTest(
    gate,
    `find on a name that is a column and a relation: ${item.title}`,
    () =>
      withOwners(async (db) => {
        expect(await found(db, item.where)).toEqual(item.expected);
      }),
    20_000,
  );

  postgresTest(
    gate,
    `filters().parse on a name that is a column and a relation: ${item.title} is accepted by find`,
    () =>
      withOwners(async (db) => {
        const parsed = await owners
          .filters({
            allow: item.allow as never,
            ...(item.relations === undefined ? {} : { relations: item.relations }),
          })
          .parse(item.request);
        expect(await found(db, parsed.where as object)).toEqual(item.expected);
      }),
    20_000,
  );
}
