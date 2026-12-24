/**
 * Sequences of tables that declare a `namespace`.
 *
 * A sequence one column owns lives in that column's table's schema: it is created, owned,
 * granted, and read there, and follows the table when the table moves. A sequence several
 * columns use, or none, stays in the catalog schema, and a `nextval()` elsewhere names it.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, withLoopProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const ROLES = `roles: {
    migration: { name: "okm_seqns_migrator" },
    app: { name: "okm_seqns_app" },
    reporting: { name: "okm_seqns_reporting" },
    reader: { name: "okm_seqns_reader" },
  }`;

/** A named, a column-owned, and an identity sequence, each on its own table in `namespace`. */
function three(namespace: string | undefined, appGrants: boolean): string {
  const grants = appGrants ? `grants: { app: ["usage"] }` : "";
  const tableGrants = appGrants ? `grants: { app: "write" }` : "";
  const options = [namespace === undefined ? "" : `namespace: "${namespace}"`, tableGrants]
    .filter((item) => item !== "")
    .join(", ");
  return `import { schema, table, t } from "okmodel/pg";
import { sequence } from "okmodel/seq";

const named = table("named", {
  id: t.text().primaryKey(),
  seq: sequence("ev_s", { comment: "events", ${grants} }).column(),
}, { ${options} });
const anonymous = table("anonymous", {
  id: t.text().primaryKey(),
  seq: sequence({ ${grants} }).column(),
}, { ${options} });
const numbered = table("numbered", {
  id: t.text(),
  seq: t.identity(${appGrants ? `{ grants: { app: ["usage"] } }` : ""}),
}, { ${options} });

const plain = table("plain", { id: t.text().primaryKey() });

export default schema({ tables: [named, anonymous, numbered, plain] });
`;
}

const TABLES = ["named", "anonymous", "numbered"] as const;
const SEQUENCES = ["anonymous_seq_seq", "ev_s", "numbered_seq_seq"];

async function query(url: string, text: string): Promise<Record<string, unknown>[]> {
  const sql = openPostgres(url);
  try {
    return await sql.unsafe<Record<string, unknown>[]>(text);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function must(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`${argv.join(" ")}\n${ran.out}`);
  return ran.out;
}

/** This file's own roles, with the migrator owning `public` and allowed to create schemas. */
async function withDatabase<T>(fn: (url: string) => Promise<T>): Promise<T> {
  const database = await createIsolatedDatabase();
  try {
    for (const role of ["migrator", "app", "reporting", "reader"]) {
      await query(database.url, `create role okm_seqns_${role}`).catch(() => undefined);
    }
    await query(database.url, "alter schema public owner to okm_seqns_migrator");
    // `push` writes its ledger as the connecting role after assuming the migrator.
    await query(database.url, "grant pg_read_all_data, pg_write_all_data to okm_seqns_migrator");
    const [row] = await query(database.url, "select current_database() as name");
    await query(
      database.url,
      `grant create on database "${String(row?.name)}" to okm_seqns_migrator`,
    );
    return await fn(database.url);
  } finally {
    await database.close();
  }
}

/** Each sequence as `schema.name`, in name order. */
async function sequences(url: string): Promise<string[]> {
  const rows = await query(
    url,
    `select schemaname as s, sequencename as n from pg_sequences
     where sequencename not like 'okm%' order by 2, 1`,
  );
  return rows.map((row) => `${String(row.s)}.${String(row.n)}`);
}

/** Inserts one row per table as the app role and returns the number each drew. */
async function insert(url: string, namespace: string, id: string): Promise<number[]> {
  const drawn: number[] = [];
  for (const name of TABLES) {
    const rows = await query(
      url,
      `set role okm_seqns_app; insert into ${namespace}.${name} (id) values ('${id}') returning seq`,
    ).then((result) => result.flat() as Record<string, unknown>[]);
    drawn.push(Number(rows.at(-1)?.seq));
  }
  return drawn;
}

/** `check` reports nothing and `migrate verify` replays the history. */
async function proven(project: LoopProject): Promise<void> {
  expect(await must(project, "check")).not.toContain("drift");
  await must(project, "migrate", "verify");
}

/** `pull` into an empty project, then `check` there. */
async function pulls(url: string, source: string, namespaces: readonly string[]): Promise<void> {
  const outcome = await closedLoop(source, url, {
    pullArgs: namespaces.flatMap((name) => ["--namespace", name]),
  });
  if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
}

for (const appGrants of [true, false]) {
  const label = appGrants ? "with app grants" : "without app grants";

  postgresTest(
    gate,
    `fresh, ${label}: apply puts every owned sequence in its table's namespace`,
    async () => {
      await withDatabase(async (url) => {
        await withLoopProject(
          url,
          three("oke", appGrants),
          async (project) => {
            await must(project, "generate", "init");
            await must(project, "migrate", "apply");
            expect(await sequences(url)).toEqual(SEQUENCES.map((name) => `oke.${name}`));
            expect(await insert(url, "oke", "a")).toEqual([1, 1, 1]);
            await proven(project);
          },
          ROLES,
        );
      });
    },
    300_000,
  );

  postgresTest(
    gate,
    `fresh, ${label}: push does the same and a second push has no changes`,
    async () => {
      await withDatabase(async (url) => {
        await withLoopProject(
          url,
          three("oke", appGrants),
          async (project) => {
            await must(project, "push");
            expect(await sequences(url)).toEqual(SEQUENCES.map((name) => `oke.${name}`));
            expect(await insert(url, "oke", "a")).toEqual([1, 1, 1]);
            expect(await must(project, "push")).toContain("no changes");
          },
          ROLES,
        );
      });
    },
    300_000,
  );

  postgresTest(
    gate,
    `moved, ${label}: the sequences follow their tables and keep their values`,
    async () => {
      await withDatabase(async (url) => {
        await withLoopProject(
          url,
          three(undefined, appGrants),
          async (project) => {
            await must(project, "generate", "init");
            await must(project, "migrate", "apply");
            expect(await insert(url, "public", "a")).toEqual([1, 1, 1]);

            for (const [from, to, next] of [
              ["public", "oke", 2],
              ["oke", "engine", 3],
            ] as const) {
              project.write(three(to, appGrants));
              await must(project, "generate");
              const files = readdirSync(join(project.dir, "migrations"))
                .filter((name) => name.endsWith(".sql"))
                .sort();
              const text = readFileSync(
                join(project.dir, "migrations", files.at(-1) ?? ""),
                "utf8",
              );
              expect(text).toContain(`alter table "${from}"."named" set schema "${to}"`);
              expect(text).not.toMatch(/create sequence|drop sequence|alter sequence|set default/i);
              expect(text).not.toContain(`"${from}"."ev_s"`);
              await must(project, "migrate", "apply");
              expect(await sequences(url)).toEqual(SEQUENCES.map((name) => `${to}.${name}`));
              expect(await insert(url, to, `b${String(next)}`)).toEqual([next, next, next]);
              await proven(project);
            }
          },
          ROLES,
        );
      });
    },
    300_000,
  );
}

postgresTest(
  gate,
  "pull of owned sequences in another namespace checks clean",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await pulls(database.url, three("oke", false), ["public", "oke"]);
    } finally {
      await database.close();
    }
  },
  300_000,
);

/** `doc_no` is used in two namespaces, `spare` by no column, and `tickets` is a counter. */
function shared(options: { readonly home?: string; readonly ref?: boolean } = {}): string {
  const namespace = options.home === undefined ? "" : `, { namespace: "${options.home}" }`;
  const rows =
    options.ref === true ? `, requiredRows: { key: "id", rows: [{ id: "seed", no: 40 }] }` : "";
  return `import { schema, table, t } from "okmodel/pg";
import { sequence } from "okmodel/seq";

const docNo = sequence("doc_no");
const spare = sequence("spare_no");
const memos = table("memos", { id: t.text().primaryKey(), no: docNo.column() });
const bills = table("bills", { id: t.text().primaryKey(), no: docNo.column() }${namespace});
const tickets = table("tickets", {
  id: t.text().primaryKey(),
  queue: t.text(),
  no: sequence("ticket_no").column({ scope: ["queue"] }),
}${namespace});
const cards = table("cards", { id: t.text().primaryKey(), no: sequence("card_no").column() }${
    options.home === undefined && rows === ""
      ? ""
      : `, { ${options.home === undefined ? "" : `namespace: "${options.home}"`}${rows} }`
  });

export default schema({ tables: [memos, bills, tickets, cards], sequences: [docNo, spare] });
`;
}

async function draw(url: string, table: string, id: string, extra = ""): Promise<number> {
  const rows = await query(
    url,
    `insert into ${table} (id${extra === "" ? "" : ", queue"}) values ('${id}'${extra === "" ? "" : `, '${extra}'`}) returning no`,
  );
  return Number(rows[0]?.no);
}

postgresTest(
  gate,
  "a shared or unused sequence stays in the catalog namespace, and a counter follows its table",
  async () => {
    const database = await createIsolatedDatabase();
    const { url } = database;
    try {
      await withLoopProject(url, shared(), async (project) => {
        await must(project, "generate", "init");
        await must(project, "migrate", "apply");
        expect(await draw(url, "public.memos", "a")).toBe(1);
        expect(await draw(url, "public.bills", "a")).toBe(2);
        expect(await draw(url, "public.tickets", "a", "q")).toBe(1);
        expect(await draw(url, "public.cards", "a")).toBe(1);

        project.write(shared({ home: "oke" }));
        await must(project, "generate");
        await must(project, "migrate", "apply");
        expect(await sequences(url)).toEqual(["oke.card_no", "public.doc_no", "public.spare_no"]);
        expect(await draw(url, "public.memos", "b")).toBe(3);
        expect(await draw(url, "oke.bills", "b")).toBe(4);
        expect(await draw(url, "oke.tickets", "b", "q")).toBe(2);
        expect(await draw(url, "oke.cards", "b")).toBe(2);
        const counters = await query(
          url,
          `select n.nspname || '.' || p.proname as name from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace where p.proname like 'okm%ticket_no%' order by 1`,
        );
        expect(counters.map((row) => row.name)).toEqual([
          "oke.okm_assign_ticket_no_no",
          "oke.okm_next_ticket_no",
        ]);
        await proven(project);
        const doctor = await project.run("doctor", "--production");
        expect(doctor.out).not.toMatch(/OKM220[57]/);
      });
    } finally {
      await database.close();
    }
  },
  300_000,
);

postgresTest(
  gate,
  "fresh shared sequences and reference rows apply, pull, and check",
  async () => {
    const database = await createIsolatedDatabase();
    const { url } = database;
    try {
      await withLoopProject(url, shared({ home: "oke", ref: true }), async (project) => {
        await must(project, "generate", "init");
        await must(project, "migrate", "apply");
        // The reference row holds 40, and the sequence it came from is past it.
        expect(await draw(url, "oke.cards", "a")).toBe(41);
        expect(await draw(url, "oke.bills", "a")).toBe(1);
        await proven(project);
      });
      const other = await createIsolatedDatabase();
      try {
        await pulls(other.url, shared({ home: "oke" }), ["public", "oke"]);
      } finally {
        await other.close();
      }
    } finally {
      await database.close();
    }
  },
  300_000,
);

postgresTest(
  gate,
  "a configured catalog namespace: a table that names another takes its sequence with it",
  async () => {
    const database = await createIsolatedDatabase();
    const { url } = database;
    try {
      await withLoopProject(
        url,
        shared({ home: "oke" }),
        async (project) => {
          await must(project, "generate", "init");
          await must(project, "migrate", "apply");
          expect(await sequences(url)).toEqual(["oke.card_no", "app.doc_no", "app.spare_no"]);
          expect(await draw(url, "app.memos", "a")).toBe(1);
          expect(await draw(url, "oke.bills", "a")).toBe(2);
          expect(await draw(url, "oke.cards", "a")).toBe(1);
          await proven(project);
        },
        `namespace: "app"`,
      );
    } finally {
      await database.close();
    }
  },
  300_000,
);

/** `bills` in `oke` draws from `run_no`, and `memos` in `public` starts and stops using it. */
function joined(both: boolean): string {
  return `import { schema, table, t } from "okmodel/pg";
import { sequence } from "okmodel/seq";

const bills = table("bills", { id: t.text().primaryKey(), no: sequence("run_no").column() }, { namespace: "oke" });
const memos = table("memos", { id: t.text().primaryKey()${both ? ', no: sequence("run_no").column()' : ""} });

export default schema({ tables: [bills, memos] });
`;
}

postgresTest(
  gate,
  "a second table starting or stopping to use a sequence moves it and keeps its value",
  async () => {
    const database = await createIsolatedDatabase();
    const { url } = database;
    try {
      await withLoopProject(url, joined(false), async (project) => {
        await must(project, "generate", "init");
        await must(project, "migrate", "apply");
        expect(await draw(url, "oke.bills", "a")).toBe(1);

        project.write(joined(true));
        await must(project, "generate");
        await must(project, "migrate", "apply");
        expect(await sequences(url)).toEqual(["public.run_no"]);
        expect(await draw(url, "oke.bills", "b")).toBe(2);
        await proven(project);

        project.write(joined(false));
        await must(project, "generate", "--ack", "OKM1512=test");
        await must(project, "migrate", "apply");
        expect(await sequences(url)).toEqual(["oke.run_no"]);
        expect(await draw(url, "oke.bills", "c")).toBe(3);
        await proven(project);
      });
    } finally {
      await database.close();
    }
  },
  300_000,
);
