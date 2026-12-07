/**
 * A composite in an array, a composite inside a composite, and a composite with an array field.
 *
 * Each shape is the closed loop with a row at v1 and a v2 that adds the column, then a script that
 * writes a row through the client and reads it back, and the pulled project that declares the
 * same types. The assertions read what the client returned and what `pull` wrote.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { closedLoop } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Shape = {
  readonly title: string;
  /** Type declarations, above the table. */
  readonly types: string;
  /** The column the table gains at v2. */
  readonly column: string;
  /** The value the script writes, as source text. */
  readonly value: string;
  /** What the client reads back, as JSON. */
  readonly read: unknown;
  /** What the pulled project has to declare, in the files it wrote. */
  readonly pulled: readonly RegExp[];
};

const SHAPES: readonly Shape[] = [
  {
    title: "a composite array column",
    types: 'const address = composite("address", { street: t.text(), city: t.text() });',
    column: "address.array().nullable()",
    value:
      '[{ street: "Main St", city: "Springfield" }, { street: "High St", city: "Shelbyville" }]',
    read: [
      { street: "Main St", city: "Springfield" },
      { street: "High St", city: "Shelbyville" },
    ],
    pulled: [/composite\("address"/, /\.array\(\)\.nullable\(\)/],
  },
  {
    title: "a composite with a composite field",
    types: `const geo = composite("geo", { lat: t.integer(), lng: t.integer() });
const place = composite("place", { name: t.text(), geo });`,
    column: "place.nullable()",
    value: '{ name: "Home", geo: { lat: 4, lng: 7 } }',
    read: { name: "Home", geo: { lat: 4, lng: 7 } },
    pulled: [/composite\("geo"/, /composite\("place"/, /geo/],
  },
  {
    title: "a composite with an array field",
    types: 'const tagged = composite("tagged", { label: t.text(), tags: t.text().array() });',
    column: "tagged.nullable()",
    value: '{ label: "a", tags: ["x", "y"] }',
    read: { label: "a", tags: ["x", "y"] },
    pulled: [/composite\("tagged"/, /t\.text\(\)\.array\(\)/],
  },
];

function program(shape: Shape, withColumn: boolean): string {
  return `import { schema, table, t } from "okmodel/pg";
import { composite } from "okmodel/pg/composite";

${shape.types}

export const items = table("items", { id: t.integer().primaryKey()${withColumn ? `, extra: ${shape.column}` : ""} });
export default schema({ tables: [items] });
`;
}

const SCRIPT = (value: string): string => `import { connect } from "okmodel/pg/postgresjs";
import schema from "./schema.ts";

await using db = connect(process.env.DATABASE_URL!, { schema });
await db.items.insert({ id: 2, extra: ${value} });
const row = await db.items.one({ where: { id: 2 } });
const first = await db.items.one({ where: { id: 1 } });
console.log(JSON.stringify({ written: row?.extra, before: first?.extra }));
`;

for (const shape of SHAPES) {
  postgresTest(
    gate,
    `${shape.title} applies, writes and reads back, checks ok, and pulls back`,
    async () => {
      const database = await createIsolatedDatabase();
      try {
        const outcome = await closedLoop(program(shape, false), database.url, {
          baseline: true,
          script: SCRIPT(shape.value),
          evolve: {
            seed: ["insert into items (id) values (1)"],
            next: program(shape, true),
          },
        });
        if (outcome.kind !== "passed") {
          throw new Error(
            `closed loop ${outcome.kind}${"step" in outcome ? ` at ${outcome.step}` : ""}: ${"detail" in outcome ? outcome.detail : ""}`,
          );
        }
        const printed = outcome.outputs.script?.trim().split("\n").at(-1) ?? "";
        expect(JSON.parse(printed)).toEqual({ written: shape.read, before: null });
        const files = Object.values(outcome.pulled).join("\n");
        for (const pattern of shape.pulled) expect(files).toMatch(pattern);
      } finally {
        await database.close();
      }
    },
    240_000,
  );
}
