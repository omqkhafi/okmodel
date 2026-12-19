/**
 * A policy `using` or `check` that is an `Expr` is accepted wherever a where object is.
 *
 * Each variant runs the closed loop (`generate init`, `migrate apply`, `check`, `migrate verify`,
 * `pull`, `check` on the pulled project, and a baseline on it) with rows at v1 and a v2 that
 * changes the policy. The assertions read what the server stores and what `pull` wrote.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, type LoopOutcome } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** A schema module with one `notes` table and the given policies, as source text. */
function program(policies: string, extra = ""): string {
  return `import { schema, table, t } from "okmodel/pg";
import { and, includes, or } from "okmodel/expr";
import "okmodel/policy";
import { sessionSettings } from "okmodel/session";

const session = sessionSettings({
  userId: { name: "app.user_id", type: "uuid" },
  principal: { name: "app.principal", type: "uuid" },
  scopeList: { name: "app.scopes", type: "text[]" },
});
void session;

const notes = table(
  "notes",
  { id: t.uuid().primaryKey(), ownerId: t.uuid(), locked: t.boolean(), level: t.integer(), tag: t.text() },
  {
    policies: () => ({
${policies}
    }),
  },
);
${extra}
export default schema({ tables: [notes] });
`;
}

const SEED = [
  "insert into notes (id, \"ownerId\", locked, level, tag) values ('01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21', '01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d', false, 1, 'a')",
];

/** The policies the server stores for `notes`, by name. */
async function stored(
  url: string,
): Promise<Record<string, { cmd: string; qual: string | null; check: string | null }>> {
  const sql = openPostgres(url);
  try {
    const rows = await sql.unsafe(
      "select policyname, cmd, qual, with_check from pg_policies where tablename = 'notes'",
    );
    return Object.fromEntries(
      rows.map((row) => [row.policyname, { cmd: row.cmd, qual: row.qual, check: row.with_check }]),
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}

type Passed = Extract<LoopOutcome, { kind: "passed" }>;

/** Runs the loop and fails the test with the step that broke, not a bare "failed". */
async function loop(v1: string, v2: string, url: string): Promise<Passed> {
  const outcome = await closedLoop(v1, url, {
    baseline: true,
    evolve: { seed: SEED, next: v2 },
  });
  if (outcome.kind !== "passed") {
    throw new Error(
      `closed loop ${outcome.kind}${"step" in outcome ? ` at ${outcome.step}` : ""}: ${"detail" in outcome ? outcome.detail : ""}`,
    );
  }
  return outcome;
}

/** The pulled `schema.ts`, the file `pull` writes the table into. */
function pulledText(outcome: Passed): string {
  return Object.values(outcome.pulled).join("\n");
}

/** The one line `pull` wrote for a policy. It writes the stored predicate as `sql` text. */
function pulledPolicy(pulled: string, name: string): string {
  const line = pulled.split("\n").find((text) => text.trimStart().startsWith(`${name}: {`));
  if (line === undefined) throw new Error(`pull wrote no policy ${name}:\n${pulled}`);
  return line;
}

type Variant = {
  readonly title: string;
  readonly v1: string;
  readonly v2: string;
  readonly expect: (policies: Awaited<ReturnType<typeof stored>>, pulled: string) => void;
};

const VARIANTS: readonly Variant[] = [
  {
    title: "a where object using, the control that has always worked",
    v1: program(`      read: { for: "select", to: "public", using: { locked: false, level: 1 } },`),
    v2: program(`      read: { for: "select", to: "public", using: { locked: false, level: 2 } },`),
    expect(policies, pulled) {
      expect(policies.read?.qual).toContain("2");
      expect(pulledPolicy(pulled, "read")).toContain('for: "select", to: "public", using: sql`');
    },
  },
  {
    title: "an Expr using on a select policy",
    v1: program(
      `      read: { for: "select", to: "public", using: and([{ locked: false }, { level: 1 }]) },`,
    ),
    v2: program(
      `      read: { for: "select", to: "public", using: and([{ locked: false }, { level: 2 }]) },`,
    ),
    expect(policies, pulled) {
      expect(policies.read?.cmd).toBe("SELECT");
      expect(policies.read?.qual).toContain("level");
      expect(policies.read?.qual).toContain("2");
      expect(policies.read?.check).toBeNull();
      expect(pulledPolicy(pulled, "read")).toContain('for: "select", to: "public", using: sql`');
    },
  },
  {
    title: "an Expr check on an insert policy",
    v1: program(`      add: { for: "insert", to: "public", check: and([{ locked: false }]) },`),
    v2: program(
      `      add: { for: "insert", to: "public", check: and([{ locked: false }, { level: 1 }]) },`,
    ),
    expect(policies, pulled) {
      expect(policies.add?.cmd).toBe("INSERT");
      expect(policies.add?.check).toContain("level");
      expect(pulledPolicy(pulled, "add")).toContain('for: "insert", to: "public", check: sql`');
    },
  },
  {
    title: "an Expr using and an Expr check on an update policy",
    v1: program(
      `      edit: { for: "update", to: "public", using: and([{ locked: false }]), check: and([{ locked: false }]) },`,
    ),
    v2: program(
      `      edit: { for: "update", to: "public", using: and([{ locked: false }]), check: and([{ locked: false }, { level: 3 }]) },`,
    ),
    expect(policies, pulled) {
      expect(policies.edit?.cmd).toBe("UPDATE");
      expect(policies.edit?.qual).toContain("locked");
      expect(policies.edit?.check).toContain("level");
      expect(pulledPolicy(pulled, "edit")).toMatch(
        /for: "update", to: "public", using: sql`.*`, check: sql`/,
      );
    },
  },
  {
    title: "an Expr using and an Expr check on a for all policy",
    v1: program(
      `      every: { for: "all", to: "public", using: and([{ locked: false }]), check: and([{ locked: false }]) },`,
    ),
    v2: program(
      `      every: { for: "all", to: "public", using: and([{ locked: false }, { level: 4 }]), check: and([{ locked: false }]) },`,
    ),
    expect(policies, pulled) {
      expect(policies.every?.cmd).toBe("ALL");
      expect(policies.every?.qual).toContain("level");
      expect(policies.every?.check).toContain("locked");
      expect(pulledPolicy(pulled, "every")).toMatch(/to: "public", using: sql`.*`, check: sql`/);
    },
  },
  {
    title: "an Expr policy beside a where object policy on the same table",
    v1: program(`      plain: { for: "select", to: "public", using: { locked: false } },
      built: { for: "update", to: "public", using: and([{ level: 1 }]) },`),
    v2: program(`      plain: { for: "select", to: "public", using: { locked: false } },
      built: { for: "update", to: "public", using: and([{ level: 2 }]) },`),
    expect(policies, pulled) {
      expect(Object.keys(policies).sort()).toEqual(["built", "plain"]);
      expect(policies.plain?.qual).toContain("locked");
      expect(policies.built?.qual).toContain("2");
      expect(pulledPolicy(pulled, "plain")).toContain("using: sql`");
      expect(pulledPolicy(pulled, "built")).toContain("using: sql`");
    },
  },
  {
    title: "an Expr that uses a session setting handle",
    v1: program(
      `      own: { for: "select", to: "public", using: and([{ ownerId: session.handles.userId }, { locked: false }]) },`,
    ),
    v2: program(
      `      own: { for: "select", to: "public", using: and([{ ownerId: session.handles.userId }, { locked: false }, { level: 1 }]) },`,
    ),
    expect(policies, pulled) {
      expect(policies.own?.qual).toContain("app.user_id");
      expect(policies.own?.qual).toContain("level");
      expect(pulledPolicy(pulled, "own")).toContain("app.user_id");
    },
  },
  {
    title: "an or() of expressions with and() nested, restrictive",
    v1: program(
      `      read: { as: "restrictive", for: "select", to: "public", using: or([includes(session.handles.scopeList, "invoices:read"), and([includes(session.handles.scopeList, "invoices:read:own"), { ownerId: session.handles.principal }])]) },`,
    ),
    v2: program(
      `      read: { as: "restrictive", for: "select", to: "public", using: or([includes(session.handles.scopeList, "invoices:read"), and([includes(session.handles.scopeList, "invoices:read:own"), { ownerId: session.handles.principal }, { locked: false }]), { level: 9 }]) },`,
    ),
    expect(policies, pulled) {
      expect(policies.read?.qual).toContain(" OR ");
      expect(policies.read?.qual).toContain("app.principal");
      expect(policies.read?.qual).toContain("level");
      expect(pulledPolicy(pulled, "read")).toContain("app.scopes");
    },
  },
];

for (const variant of VARIANTS) {
  postgresTest(
    gate,
    `policy Expr: ${variant.title} applies, checks ok, pulls back, and evolves`,
    async () => {
      const database = await createIsolatedDatabase();
      try {
        const outcome = await loop(variant.v1, variant.v2, database.url);
        variant.expect(await stored(database.url), pulledText(outcome));
      } finally {
        await database.close();
      }
    },
    240_000,
  );
}
