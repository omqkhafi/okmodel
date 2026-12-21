/**
 * A policy calls a function declared in `schema({ functions })` with a typed `fn()` call.
 *
 * Each variant runs the closed loop (`generate init`, `migrate apply`, `check`, `migrate verify`,
 * `pull`, `check` on the pulled project, and a baseline on it) with rows at v1 and a v2 that
 * changes the policy and the body of the function. The catalog namespace and the function
 * namespace vary, because the call text names the schema and every place that moves a catalog
 * has to move the text with the function.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, type LoopOutcome } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Places = {
  /** `defineConfig({ namespace })`, or the default `public`. */
  readonly catalog?: string;
  /** `fn({ namespace })`, or the default. */
  readonly fn?: string;
};

const VIEWER = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";

/** A schema module with a function and the policies that call it. `level` changes between v1 and v2. */
function program(places: Places, level: number, body: string): string {
  const namespace = places.fn === undefined ? "" : `namespace: ${JSON.stringify(places.fn)}, `;
  return `import { ident, schema, table, t, sql } from "okmodel/pg";
import { fn } from "okmodel/fn";
import { and, or } from "okmodel/expr";
import "okmodel/policy";

const viewer = fn("viewer", {
  returns: t.uuid(),
  language: "sql",
  volatility: "stable",
  ${namespace}body: sql\`begin atomic select '${VIEWER}'::uuid; end\`,
});

const canSee = fn("can_see", {
  arguments: [{ name: "owner", type: t.uuid() }, { name: "floor", type: t.integer() }],
  returns: t.boolean(),
  language: "sql",
  volatility: "stable",
  ${namespace}body: sql\`${body}\`,
});

const notes = table(
  "notes",
  { id: t.uuid().primaryKey(), ownerId: t.uuid(), locked: t.boolean(), level: t.integer() },
  {
    policies: () => ({
      mine: { for: "select", to: "public", using: { ownerId: viewer() } },
      seen: { for: "update", to: "public", using: canSee(ident("ownerId"), ${level}) },
      open: {
        as: "restrictive",
        for: "select",
        to: "public",
        using: or([canSee(ident("ownerId"), 0), and([{ locked: false }, { level: ${level} }])]),
      },
    }),
  },
);

export default schema({ functions: [viewer, canSee], tables: [notes] });
`.replace(
    'import { schema, table, t, sql } from "okmodel/pg";',
    'import { ident, schema, table, t, sql } from "okmodel/pg";',
  );
}

const BODY_1 = "begin atomic select owner is not null and floor >= 0; end";
const BODY_2 = "begin atomic select owner is not null and floor >= 1; end";

/** One row in `notes`, wherever the catalog put the table. */
function seed(places: Places): readonly string[] {
  return [
    `insert into "${places.catalog ?? "public"}"."notes" (id, "ownerId", locked, level) values ('01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21', '${VIEWER}', false, 1)`,
  ];
}

type Stored = {
  readonly policies: Record<string, { qual: string | null }>;
  readonly homes: Record<string, string>;
};

/** The policies the server stores for `notes`, and the schema of each function. */
async function stored(url: string): Promise<Stored> {
  const sql = openPostgres(url);
  try {
    const policies = await sql.unsafe(
      "select policyname, qual from pg_policies where tablename = 'notes'",
    );
    const homes = await sql.unsafe(
      "select p.proname, n.nspname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.proname in ('viewer', 'can_see')",
    );
    return {
      policies: Object.fromEntries(policies.map((row) => [row.policyname, { qual: row.qual }])),
      homes: Object.fromEntries(homes.map((row) => [row.proname, row.nspname])),
    };
  } finally {
    await sql.end({ timeout: 5 });
  }
}

type Passed = Extract<LoopOutcome, { kind: "passed" }>;

async function loop(places: Places, url: string): Promise<Passed> {
  const outcome = await closedLoop(program(places, 1, BODY_1), url, {
    // The baseline step drops the ledger by its public name.
    baseline: places.catalog === undefined,
    ...(places.catalog === undefined
      ? {}
      : { config: `namespace: ${JSON.stringify(places.catalog)}` }),
    pullArgs: [
      "--namespace",
      places.catalog ?? "public",
      ...(places.fn !== undefined && places.fn !== (places.catalog ?? "public")
        ? ["--namespace", places.fn]
        : []),
    ],
    evolve: { seed: seed(places), next: program(places, 2, BODY_2) },
  });
  if (outcome.kind !== "passed") {
    throw new Error(
      `closed loop ${outcome.kind}${"step" in outcome ? ` at ${outcome.step}` : ""}: ${"detail" in outcome ? outcome.detail : ""}`,
    );
  }
  return outcome;
}

const CASES: readonly {
  readonly title: string;
  readonly places: Places;
  /** Where the functions end up. */
  readonly home: string;
}[] = [
  { title: "catalog public and function public", places: {}, home: "public" },
  { title: "function namespace oke under a public catalog", places: { fn: "oke" }, home: "oke" },
  { title: "catalog oke and a default function", places: { catalog: "oke" }, home: "oke" },
  {
    title: "catalog oke and function namespace oke",
    places: { catalog: "oke", fn: "oke" },
    home: "oke",
  },
  {
    title: "catalog app and function namespace oke: the function stays in oke",
    places: { catalog: "app", fn: "oke" },
    home: "oke",
  },
];

for (const item of CASES) {
  postgresTest(
    gate,
    `policy function call: ${item.title} applies, checks ok, replays, pulls back, and evolves`,
    async () => {
      const database = await createIsolatedDatabase();
      try {
        const outcome = await loop(item.places, database.url);
        const after = await stored(database.url);
        expect(after.homes).toEqual({ viewer: item.home, can_see: item.home });
        // The server qualifies a name that is not on the default search path.
        const named = item.home === "public" ? "" : `${item.home}.`;
        expect(after.policies.mine?.qual).toContain(`${named}viewer()`);
        expect(after.policies.seen?.qual).toContain(`${named}can_see("ownerId", 2)`);
        expect(outcome.outputs["evolve migrate apply"]).not.toContain("OKM1550");
        expect(outcome.outputs["migrate verify"]).not.toMatch(/error OKM1547/);
      } finally {
        await database.close();
      }
    },
    300_000,
  );
}
