/**
 * A type that only another type uses is in the catalog.
 *
 * Each place a type can hold another runs through the CLI under a lowercase and
 * a capitalised name: init, apply, check, verify, a second generate, then pull
 * and a check of the pulled project. No column names the held type.
 */

import { expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { closedLoop, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** `$N` is the name under test. The column `v` names only the outer type. */
const CASES: Readonly<Record<string, string>> = {
  "a range in a composite field": `const span = rangeType("$N", { subtype: t.integer() });
const outer = composite("$N_stay", { s: span });`,
  "a multirange in a composite field": `const span = rangeType("$N", { subtype: t.integer() });
const outer = composite("$N_stay", { s: span.multi() });`,
  "a range array in a composite field": `const span = rangeType("$N", { subtype: t.integer() });
const outer = composite("$N_stay", { s: span.array() });`,
  "a multirange array in a composite field": `const span = rangeType("$N", { subtype: t.integer() });
const outer = composite("$N_stay", { s: span.multi().array() });`,
  "a range two composites down": `const span = rangeType("$N", { subtype: t.integer() });
const leaf = composite("$N_leaf", { s: span });
const outer = composite("$N_stay", { l: leaf, ls: leaf.array() });`,
  "a domain over a range": `const span = rangeType("$N", { subtype: t.integer() });
const outer = t.domain("$N_over", span, sql\`lower(VALUE) > 0\`);`,
  "a domain over a multirange": `const span = rangeType("$N", { subtype: t.integer() });
const outer = t.domain("$N_over", span.multi(), sql\`lower(VALUE) > 0\`);`,
  "a domain over a range array": `const span = rangeType("$N", { subtype: t.integer() });
const outer = t.domain("$N_over", span.array(), sql\`cardinality(VALUE) > 0\`);`,
  "a domain over a domain over a range": `const span = rangeType("$N", { subtype: t.integer() });
const inner = t.domain("$N_under", span, sql\`lower(VALUE) > 0\`);
const outer = t.domain("$N_over", inner, sql\`upper(VALUE) > 0\`);`,
  "a domain over a range, in a composite field": `const span = rangeType("$N", { subtype: t.integer() });
const over = t.domain("$N_over", span, sql\`lower(VALUE) > 0\`);
const outer = composite("$N_stay", { s: over });`,
  "a range under a range": `const span = rangeType("$N", { subtype: t.integer() });
const outer = rangeType("$N_outer", { subtype: span });`,
  "a multirange under a range": `const span = rangeType("$N", { subtype: t.integer() });
const outer = rangeType("$N_outer", { subtype: span.multi() });`,
  "a domain under a range": `const zed = t.domain("$N", t.integer(), sql\`VALUE > 0\`);
const outer = rangeType("$N_outer", { subtype: zed });`,
  "an enum under a range": `const mood = t.enum("$N", ["a", "b"]);
const outer = rangeType("$N_outer", { subtype: mood });`,
  "a composite under a range": `const pair = composite("$N", { n: t.integer() });
const outer = rangeType("$N_outer", { subtype: pair });`,
};

function program(declare: string, name: string): string {
  return `import { schema, sql, table, t } from "okmodel/pg";
import { composite } from "okmodel/pg/composite";
import { rangeType } from "okmodel/pg/range";

${declare.replaceAll("$N", name)}

const x = table("x", { id: t.integer().primaryKey(), v: outer.nullable()${
    // A domain over an array has no array of its own to declare.
    declare.includes(".array(), sql") ? "" : ", vs: outer.array().nullable()"
  } });

export default schema({ tables: [x] });
`;
}

for (const [label, declare] of Object.entries(CASES)) {
  for (const name of ["kind", "Kind"]) {
    postgresTest(
      gate,
      `${label}, named ${name}`,
      async () => {
        const database = await createIsolatedDatabase();
        try {
          const outcome = await closedLoop(program(declare, name), database.url, {
            extra: [["generate"]],
          });
          if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, undefined, 2));
          expect(outcome.outputs.generate).toContain("no changes");
          // `check` passes over a column `pull` left out, so the pulled source is read too.
          const pulled = Object.values(outcome.pulled).join("\n");
          expect(pulled).toContain("v: ");
          if (!declare.includes(".array(), sql")) expect(pulled).toContain("vs: ");
        } finally {
          await database.close();
        }
      },
      180_000,
    );
  }
}

postgresTest(
  gate,
  "a snapshot written before a domain recorded its range gets one migration with no SQL",
  async () => {
    const database = await createIsolatedDatabase();
    const declare = `const span = rangeType("span", { subtype: t.integer() });
const outer = t.domain("over", span, sql\`lower(VALUE) > 0\`);`;
    try {
      await withLoopProject(database.url, program(declare, "span"), async (project) => {
        const ok = async (...argv: string[]): Promise<string> => {
          const ran = await project.run(...argv);
          if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}\n${ran.out}`);
          return ran.out;
        };
        await ok("generate", "init");
        // The snapshot an earlier version wrote: the domain has no edge to its range.
        const path = join(project.dir, "migrations", "0001_init.catalog.json");
        const stored = JSON.parse(readFileSync(path, "utf8")) as {
          objects: { kind: string; identity: { name: string }; dependencies: unknown[] }[];
        };
        for (const object of stored.objects) {
          if (object.kind === "type" && object.identity.name === "over") object.dependencies = [];
        }
        writeFileSync(path, JSON.stringify(stored));
        await ok("migrate", "apply");
        expect(await ok("generate")).toContain("0002_migration.sql");
        await ok("migrate", "apply");
        await ok("check");
        expect(await ok("generate")).toContain("no changes");
      });
    } finally {
      await database.close();
    }
  },
  180_000,
);
