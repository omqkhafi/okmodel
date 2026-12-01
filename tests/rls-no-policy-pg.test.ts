/**
 * `rls` on a table with no policies settles: `okm check` finds nothing right after apply, and
 * `okm pull` writes the option back.
 *
 * Each variant is the closed loop with rows at v1 and a v2 that adds, changes, or removes `rls`:
 * `generate init`, `migrate apply`, `seed`, `generate`, `migrate apply`, `check`,
 * `migrate check`, `pull`, `check` on the pulled project, and a baseline on it. The assertions read
 * the flags the server stores and what `pull` wrote.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** A schema module with one `notes` table and the given table options, as source text. */
function program(options: string): string {
  return `import { schema, table, t } from "okmodel/pg";
import "okmodel/policy";

const notes = table("notes", { id: t.uuid().primaryKey(), title: t.text() }${options});
export default schema({ tables: [notes] });
`;
}

const SEED = [
  "insert into notes (id, title) values ('01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21', 'first')",
];

/** The two row-security flags the server stores for `notes`. */
async function flags(url: string): Promise<{ enabled: boolean; forced: boolean }> {
  const sql = openPostgres(url);
  try {
    const [row] = await sql.unsafe(
      "select relrowsecurity as enabled, relforcerowsecurity as forced from pg_class where relname = 'notes'",
    );
    return { enabled: row?.enabled, forced: row?.forced };
  } finally {
    await sql.end({ timeout: 5 });
  }
}

type Variant = {
  readonly title: string;
  readonly v1: string;
  readonly v2: string;
  readonly stored: { enabled: boolean; forced: boolean };
  /** Arguments after `generate`, for a step the policy of the CLI protects. */
  readonly generate?: readonly string[];
  /** What `pull` wrote into the table file. */
  readonly pulled: (table: string) => void;
};

const VARIANTS: readonly Variant[] = [
  {
    title: "rls: true and no policy",
    v1: program(""),
    v2: program(", { rls: true }"),
    stored: { enabled: true, forced: false },
    pulled(table) {
      expect(table).toContain("rls: true,");
      expect(table).not.toContain("policies:");
    },
  },
  {
    title: "rls: { enable: true, force: true } and no policy",
    v1: program(""),
    v2: program(", { rls: { enable: true, force: true } }"),
    stored: { enabled: true, forced: true },
    pulled(table) {
      expect(table).toContain("rls: { enable: true, force: true },");
      expect(table).not.toContain("policies:");
    },
  },
  {
    title: "rls: true from the first apply, then force added",
    v1: program(", { rls: true }"),
    v2: program(", { rls: { enable: true, force: true } }"),
    stored: { enabled: true, forced: true },
    pulled(table) {
      expect(table).toContain("rls: { enable: true, force: true },");
    },
  },
  {
    title: "rls: false after it was true",
    v1: program(", { rls: true }"),
    v2: program(", { rls: false }"),
    generate: ["--allow", "OKM1550=the table is open to every role again"],
    stored: { enabled: false, forced: false },
    pulled(table) {
      expect(table).not.toContain("rls:");
      expect(table).not.toContain("policies:");
    },
  },
  {
    title: "a table with a policy, the control that has always settled",
    v1: program(""),
    v2: program(
      `, { policies: () => ({ open: { for: "select", to: "public", using: { title: "first" } } }) }`,
    ),
    stored: { enabled: true, forced: false },
    pulled(table) {
      expect(table).toContain("policies: () => ({");
      expect(table).not.toContain("rls:");
    },
  },
];

for (const variant of VARIANTS) {
  postgresTest(
    gate,
    `rls without policies: ${variant.title} settles, checks ok, and pulls back`,
    async () => {
      const database = await createIsolatedDatabase();
      try {
        const outcome = await closedLoop(variant.v1, database.url, {
          baseline: true,
          evolve: {
            seed: SEED,
            next: variant.v2,
            ...(variant.generate === undefined ? {} : { generate: variant.generate }),
          },
        });
        if (outcome.kind !== "passed") {
          throw new Error(
            `closed loop ${outcome.kind}${"step" in outcome ? ` at ${outcome.step}` : ""}: ${"detail" in outcome ? outcome.detail : ""}`,
          );
        }
        expect(await flags(database.url)).toEqual(variant.stored);
        const table = Object.entries(outcome.pulled).find(([path]) => path.endsWith("notes.ts"));
        expect(table, Object.keys(outcome.pulled).join(", ")).toBeDefined();
        variant.pulled(table?.[1] ?? "");
      } finally {
        await database.close();
      }
    },
    240_000,
  );
}
