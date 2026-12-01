/**
 * Views that read views, in either order of `views: [...]`.
 *
 * Dependency order is part of the plan for every kind: a view on a view, a view on a materialized
 * view, a materialized view on a view, a materialized view on a materialized view, and a chain of
 * three. Each is the closed loop with a row at v1 and a v2 that changes the base view, so the plan
 * drops and creates in dependency order. The assertion reads what the last view returns.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Kind = "view" | "mat";

/** A chain of views over `notes`: level one reads the table, each next level reads the one before. */
type Chain = readonly Kind[];

const CHAINS: readonly { readonly title: string; readonly kinds: Chain }[] = [
  { title: "a view on a table, the control that has always worked", kinds: ["view"] },
  { title: "a materialized view on a table, the control that has always worked", kinds: ["mat"] },
  { title: "a view on a view", kinds: ["view", "view"] },
  { title: "a view on a materialized view", kinds: ["mat", "view"] },
  { title: "a materialized view on a view", kinds: ["view", "mat"] },
  { title: "a materialized view on a materialized view", kinds: ["mat", "mat"] },
  { title: "a chain of three", kinds: ["view", "mat", "view"] },
];

/** The view declarations, one per level, in dependency order. */
function declarations(kinds: Chain, changed: boolean): string[] {
  return kinds.map((kind, index) => {
    const name = `level${String(index + 1)}`;
    const source = index === 0 ? "notes" : `level${String(index)}`;
    const factory = kind === "view" ? "view" : "materializedView";
    // Level one swaps its column order at v2: the columns are not an append, so the view is dropped
    // and created again, and every view above it has to go and come back around it.
    const select = index === 0 && changed ? '["title", "id"]' : '["id", "title"]';
    const options = `{ tables: [${source}] }`;
    return `const ${name} = ${factory}("${name}", ${options}, (q) =>
  q.${source}.find({ select: ${select}, limit: 100 }),
);`;
  });
}

function program(kinds: Chain, changed: boolean, reversed: boolean): string {
  const declared = declarations(kinds, changed);
  const names = kinds.map((_, index) => `level${String(index + 1)}`);
  const listed = reversed ? [...names].reverse() : names;
  return `import { schema, table, t } from "okmodel/pg";
import { materializedView, view } from "okmodel/view";

const notes = table("notes", { id: t.identity(), title: t.text() });

${declared.join("\n\n")}

export default schema({ tables: [notes], views: [${listed.join(", ")}] });
`;
}

for (const reversed of [false, true]) {
  for (const chain of CHAINS) {
    postgresTest(
      gate,
      `${chain.title}, views listed ${reversed ? "in reverse" : "in order"}: plans in dependency order, applies, checks ok, pulls back`,
      async () => {
        const database = await createIsolatedDatabase();
        try {
          const top = `level${String(chain.kinds.length)}`;
          const outcome = await closedLoop(program(chain.kinds, false, reversed), database.url, {
            baseline: true,
            evolve: {
              seed: ["insert into notes (title) values ('first')"],
              next: program(chain.kinds, true, reversed),
              // The v2 plan drops and creates the views again, which an expand migration protects.
              generate: [
                ...(chain.kinds.includes("view")
                  ? ["--allow", "OKM1516=the views are rebuilt in the same migration"]
                  : []),
                ...(chain.kinds.includes("mat")
                  ? ["--allow", "OKM1518=the views are rebuilt in the same migration"]
                  : []),
              ],
            },
          });
          if (outcome.kind !== "passed") {
            throw new Error(
              `closed loop ${outcome.kind}${"step" in outcome ? ` at ${outcome.step}` : ""}: ${"detail" in outcome ? outcome.detail : ""}`,
            );
          }
          const sql = openPostgres(database.url);
          try {
            if (chain.kinds.includes("mat")) {
              for (const [index, kind] of chain.kinds.entries()) {
                if (kind === "mat") {
                  await sql.unsafe(`refresh materialized view level${String(index + 1)}`);
                }
              }
            }
            const rows = await sql.unsafe(`select * from ${top}`);
            expect(rows.map((row) => row.title)).toEqual(["first"]);
          } finally {
            await sql.end({ timeout: 5 });
          }
          const pulled = Object.values(outcome.pulled).join("\n");
          for (const [index, kind] of chain.kinds.entries()) {
            const name = `level${String(index + 1)}`;
            expect(pulled).toContain(
              kind === "view" ? `view("${name}"` : `materializedView("${name}"`,
            );
            // The view above reads this one, so its `tables` names the binding of the one below.
            if (index > 0) {
              expect(pulled).toMatch(
                new RegExp(`"${name}", \\{\\n  tables: \\[[^\\]]*level${String(index)}\\]`),
              );
            }
          }
        } finally {
          await database.close();
        }
      },
      240_000,
    );
  }
}
