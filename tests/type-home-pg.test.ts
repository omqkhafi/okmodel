/**
 * A table in its own namespace names each type in the schema the type is in.
 *
 * A type stays in the catalog schema, `public` here, and the table is in `app`.
 * Each case is one kind of type under a lowercase and a capitalised name, on a
 * table made new and on a column added to a table that already holds rows. A text
 * column of that table then changes its type to the managed one. Each runs through the
 * CLI twice: as the default role, and as a role whose `search_path` does not
 * have `public`, so no statement and no read may depend on the path.
 */

import { expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { type LoopProject, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const ROLE = "okm_type_home";

type Case = {
  readonly kind: string;
  /** The declarations. `$N` is the type's name. */
  readonly declare: string;
  /** Column builders of the table, by field. The added column takes rows, so each has a value for them. */
  readonly columns: string;
  /** The builder a function takes and returns. */
  readonly of?: string;
  /** A check that casts to the type by name, as a user writes one. `$N` is the name. */
  readonly check?: string;
};

const CASES: readonly Case[] = [
  {
    kind: "enum",
    declare: `const kind = t.enum("$N", ["a", "b"]);`,
    columns: `v: kind.default("a"), vs: kind.array().default(["a"])`,
    check: `sql\`\${c.v} <> 'b'::"$N"\``,
  },
  {
    kind: "domain",
    declare: `const kind = t.domain("$N", t.integer(), sql\`VALUE > 0\`);`,
    columns: `v: kind.default(1), vs: kind.array().default([1])`,
    check: `sql\`\${c.v} <> 9::"$N"\``,
  },
  {
    kind: "composite",
    declare: `const kind = composite("$N", { n: t.integer() });`,
    columns: `v: kind.default({ n: 1 }), vs: kind.array().nullable()`,
  },
  {
    kind: "range",
    declare: `const kind = rangeType("$N", { subtype: t.integer() });`,
    columns: `v: kind.default([1, 5]), vs: kind.array().nullable()`,
    check: `sql\`\${c.v} <> '[8,9)'::"$N"\``,
  },
  {
    kind: "multirange",
    declare: `const kind = rangeType("$N", { subtype: t.integer() });`,
    columns: `v: kind.multi().default([[1, 5]])`,
    of: "kind.multi()",
  },
  {
    kind: "domain over a range",
    // A domain does not declare its base, and a range's name sorts before the domain's.
    declare: `const inner = rangeType("A_$N", { subtype: t.integer() });
const kind = t.domain("$N", inner, sql\`lower(VALUE) > 0\`);`,
    columns: `r: inner.nullable(), v: kind.nullable(), vs: kind.array().nullable()`,
  },
  {
    kind: "composite of managed types",
    declare: `const mood = t.enum("$N_mood", ["a", "b"]);
const size = t.domain("$N_size", t.integer(), sql\`VALUE > 0\`);
const leaf = composite("$N_leaf", { n: t.integer() });
const span = rangeType("$N_span", { subtype: size });
const kind = composite("$N", { mood, moods: mood.array(), size, leaf, span, spans: span.multi() });`,
    // A composite does not declare a range it holds, so a column does.
    columns: `r: span.nullable(), v: kind.nullable(), vs: kind.array().nullable()`,
  },
];

const IMPORTS = `import { schema, sql, table, t } from "okmodel/pg";
import { composite } from "okmodel/pg/composite";
import { rangeType } from "okmodel/pg/range";
import { fn } from "okmodel/fn";
import { view } from "okmodel/view";
`;

const PLAIN = `const held = table("held", { id: t.integer().primaryKey() }, { namespace: "app" });

export default schema({ tables: [held] });
`;

/**
 * A view's query names a table of the catalog schema bare, so a role whose path
 * lacks `public` cannot create any such view, whatever its column types.
 */
const VIEW = `const seen = view("seen", { tables: [read] }, (q) => q.read.find({ select: ["id", "v"] }));`;

/** `retyped` changes the text column `w` of the table with rows to the type. */
function program(item: Case, name: string, lackingPublic: boolean, retyped = false): string {
  const named = (text: string): string => text.replaceAll("$N", name);
  const options =
    item.check === undefined
      ? `{ namespace: "app" }`
      : `{ namespace: "app", checks: { named: (c) => ${named(item.check)} } }`;
  const of = item.of ?? "kind";
  return `${IMPORTS}
${named(item.declare)}

const held = table("held", { id: t.integer().primaryKey(), w: ${retyped ? of : "t.text()"}.nullable(), ${item.columns} }, ${options});
const made = table("made", { id: t.integer().primaryKey(), ${item.columns} }, ${options});
const read = table("read", { id: t.integer().primaryKey(), ${item.columns} });
${lackingPublic ? "" : VIEW}
const same = fn("same", {
  arguments: [{ name: "given", type: ${of} }],
  returns: ${of},
  language: "sql",
  volatility: "immutable",
  body: sql\`select given\`,
});

export default schema({ tables: [held, made, read], ${lackingPublic ? "" : "views: [seen], "}functions: [same] });
`;
}

async function ok(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}\n${ran.out}`);
  return ran.out;
}

function migrations(project: LoopProject): string {
  const directory = join(project.dir, "migrations");
  return readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => readFileSync(join(directory, name), "utf8"))
    .join("\n");
}

/** A URL for a role that may do the migration's work and whose path lacks `public`. */
async function withoutPublic(url: string): Promise<string> {
  const sql = openPostgres(url);
  try {
    // Another worker may create the role at the same moment.
    await sql.unsafe(`create role ${ROLE} login password '${ROLE}'`).catch(() => undefined);
    const [database] = await sql`select current_database() as name`;
    const name = `"${String(database?.name)}"`;
    await sql.unsafe(`grant create on database ${name} to ${ROLE}`);
    await sql.unsafe(`grant usage, create on schema public to ${ROLE}`);
    await sql.unsafe(`alter role ${ROLE} in database ${name} set search_path = app`);
  } finally {
    await sql.end({ timeout: 5 });
  }
  const other = new URL(url);
  other.username = ROLE;
  other.password = ROLE;
  return other.toString();
}

/** Applies a table with rows, adds columns to it beside a new table, a view, and a function, then retypes one. */
async function loop(item: Case, name: string, lackingPublic: boolean): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    const url = lackingPublic ? await withoutPublic(database.url) : database.url;
    await withLoopProject(url, `${IMPORTS}\n${PLAIN}`, async (project) => {
      await ok(project, "generate", "init");
      await ok(project, "migrate", "apply");
      await seedRows(url, ["insert into app.held (id) values (1), (2)"]);
      const holds = async (): Promise<void> => {
        await ok(project, "migrate", "apply");
        await ok(project, "check");
        await ok(project, "migrate", "verify");
        expect(await ok(project, "generate")).toContain("no changes");
      };
      project.write(program(item, name, lackingPublic));
      await ok(project, "generate");
      await holds();
      project.write(program(item, name, lackingPublic, true));
      // A composite column has a check, which the retype validates.
      const acks = item.kind.startsWith("composite") ? ["OKM1524", "OKM1531"] : ["OKM1524"];
      await ok(
        project,
        "generate",
        "migration",
        ...acks.flatMap((code) => ["--ack", `${code}=the column is empty`]),
      );
      await holds();
      expect(migrations(project)).toContain(`alter column "w" set data type "public".`);
      // No statement leaves a managed type to the search path.
      expect(migrations(project)).not.toContain(`"app"."public"`);
    });
  } finally {
    await database.close();
  }
}

for (const item of CASES) {
  for (const name of ["kind", "Kind"]) {
    for (const lackingPublic of [false, true]) {
      const role = lackingPublic ? ", with a role whose search_path lacks public" : "";
      postgresTest(
        gate,
        `${item.kind} named ${name} on a table in its own namespace${role}`,
        () => loop(item, name, lackingPublic),
        120_000,
      );
    }
  }
}
