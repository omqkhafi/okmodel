/**
 * PostgreSQL drops an owned sequence with its column or its table, so the plan that drops one of
 * them writes no `drop sequence` for it. Each case goes through `okm generate` and
 * `okm migrate apply` on a database at the migration before, and again through `okm push`.
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const ROLES = `roles: {
    migration: { name: "okm_seqdrop_migrator" },
    app: { name: "okm_seqdrop_app" },
  }`;

const HEAD = `import "okmodel/policy";
import { index, schema, sql, table, t } from "okmodel/pg";
import { sequence } from "okmodel/seq";
import { view } from "okmodel/view";
import { fn, trigger, triggerType } from "okmodel/fn";

const keep = table("keep", { id: t.text().primaryKey() });
`;

/** A program with `keep` and whatever `body` declares, listed in `entries`. */
function program(body: string, entries = "tables: [keep]"): string {
  return `${HEAD}${body}\nexport default schema({ ${entries} });\n`;
}

/** `ev` with a sequence column, `seq` as it is written. */
function ev(seq: string, options = ""): string {
  return `const ev = table("ev", { id: t.text().primaryKey()${seq === "" ? "" : `, seq: ${seq}`} }${options});`;
}

const WITH_EV = "tables: [keep, ev]";
const GONE = program("");

type Case = {
  readonly name: string;
  readonly from: string;
  readonly to: string;
  /** Sequences left afterwards, as `schema.name`. */
  readonly left: readonly string[];
  readonly roles?: boolean;
  /** A schema change applied between `from` and `to`. */
  readonly between?: string;
};

/** A table and a column drop of one declaration of `seq`. */
function pair(name: string, seq: string, options = "", roles = false): Case[] {
  const from = program(ev(seq, options), WITH_EV);
  return [
    { name: `${name}: the table goes`, from, to: GONE, left: [], roles },
    {
      name: `${name}: the column goes`,
      from,
      to: program(ev("", options), WITH_EV),
      left: [],
      roles,
    },
  ];
}

const shared = (seq: boolean): string =>
  `const log = table("log", { id: t.text().primaryKey()${seq ? `, n: sequence("shared").column()` : ""} });`;
const TWO = program(
  `${ev(`sequence("shared").column()`)}\n${shared(true)}`,
  "tables: [keep, ev, log]",
);

const reads = (value: string): string =>
  `const log = table("log", { id: t.text().primaryKey(), n: ${value} });`;
const RAW = `t.bigint().default(sql\`nextval('ev_seq_seq'::regclass)\`)`;
/** The same default as a person might write it, without the cast PostgreSQL prints. */
const BARE = `t.bigint().default(sql\`nextval('ev_seq_seq')\`)`;

const RICH = `const ev = table(
  "ev",
  { id: t.text().primaryKey(), seq: sequence({ comment: "ticket" }).column().comment("number"), at: t.timestamptz().default(sql\`now()\`) },
  { indexes: (c) => [index(c.seq)], checks: { positive: (c) => sql\`\${c.seq} > 0\` }, grants: { app: "write" }, policies: () => ({ kept: { to: "okm", using: { id: "kept" } } }) },
);
const shown = view("shown", { tables: [ev] }, (q) => q.ev.find({ select: ["id", "seq"] }));
const touch = fn("touch_ev", { returns: triggerType, language: "plpgsql", body: sql\`begin return new; end\`, dependsOn: [ev] });
const touched = trigger("ev_touch", { on: ev, timing: "before", events: ["update"], level: "row", calls: touch });`;

function inAudit(text: string): string {
  const kept = `const kept = table("kept", { id: t.text().primaryKey() }, { namespace: "audit" });`;
  return text
    .replace("const keep =", `${kept}\nconst keep =`)
    .replace("tables: [keep", "tables: [kept, keep");
}

const CASES: readonly Case[] = [
  ...pair("an anonymous sequence", "sequence().column()"),
  ...pair("a named sequence", `sequence("my_seq").column()`),
  // `kept` stays in the schema, so `push` still reads it after `ev` is gone.
  ...pair("a table in another schema", "sequence().column()", `, { namespace: "audit" }`).map(
    (item) => ({ ...item, from: inAudit(item.from), to: inAudit(item.to) }),
  ),
  ...pair("a grant on the sequence", `sequence({ grants: { app: ["usage"] } }).column()`, "", true),
  {
    name: "a view, function, trigger, policy, index, check, and comments go with the table",
    roles: true,
    from: program(
      RICH,
      "tables: [keep, ev], views: [shown], functions: [touch], triggers: [touched]",
    ),
    to: GONE,
    left: [],
  },
  {
    name: "a shared sequence outlives the table that owns it",
    from: TWO,
    to: program(shared(true), "tables: [keep, log]"),
    left: ["public.shared"],
  },
  {
    name: "a shared sequence outlives the column that owns it",
    from: TWO,
    to: program(`${ev("")}\n${shared(true)}`, "tables: [keep, ev, log]"),
    left: ["public.shared"],
  },
  {
    name: "a shared sequence stays when a table that does not own it goes",
    from: TWO,
    to: program(ev(`sequence("shared").column()`), WITH_EV),
    left: ["public.shared"],
  },
  { name: "a shared sequence goes once with both tables", from: TWO, to: GONE, left: [] },
  {
    name: "another table's default stops reading the sequence as its owner goes",
    from: program(`${ev("sequence().column()")}\n${reads(RAW)}`, "tables: [keep, ev, log]"),
    to: program(reads("t.bigint()"), "tables: [keep, log]"),
    left: [],
  },
  {
    name: "both tables that read one table's sequence go",
    from: program(`${ev("sequence().column()")}\n${reads(RAW)}`, "tables: [keep, ev, log]"),
    to: GONE,
    left: [],
  },
  {
    name: "the column stays and its sequence goes",
    from: program(ev("sequence().column()"), WITH_EV),
    to: program(ev("t.bigint()"), WITH_EV),
    left: [],
  },
  {
    name: "a sequence its column no longer reads is still dropped with the column",
    from: program(ev("sequence().column()"), WITH_EV),
    between: program(ev("t.bigint()"), `tables: [keep, ev], sequences: [sequence("ev_seq_seq")]`),
    to: program(ev(""), WITH_EV),
    left: [],
  },
  {
    name: "a standalone sequence goes",
    from: program("", `tables: [keep], sequences: [sequence("lone")]`),
    to: GONE,
    left: [],
  },
  {
    name: "a sequence declared before its column never had an owner",
    from: program("", `tables: [keep], sequences: [sequence("lone")]`),
    between: program(ev(`sequence("lone").column()`), WITH_EV),
    to: program(ev(""), WITH_EV),
    left: [],
  },
  {
    name: "the owner is renamed and then dropped",
    from: program(ev("sequence().column()"), WITH_EV),
    between: program(
      `const moved = table("moved", { id: t.text().primaryKey(), seq: sequence("ev_seq_seq").column() }, { renamedFrom: "ev" });`,
      "tables: [keep, moved]",
    ),
    to: GONE,
    left: [],
  },
];

async function query(url: string, text: string): Promise<Record<string, unknown>[]> {
  const sql = openPostgres(url);
  try {
    return await sql.unsafe<Record<string, unknown>[]>(text);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function sequences(url: string): Promise<string[]> {
  const rows = await query(
    url,
    `select schemaname as s, sequencename as n from pg_sequences
     where sequencename not like 'okm%' order by 1, 2`,
  );
  return rows.map((row) => `${String(row.s)}.${String(row.n)}`);
}

/** Each sequence with the column that owns it. */
async function owners(url: string): Promise<string[]> {
  const rows = await query(
    url,
    `select s.relname || ' ' || t.relname || '.' || a.attname as link
     from pg_depend d
     join pg_class s on s.oid = d.objid and s.relkind = 'S'
     join pg_class t on t.oid = d.refobjid
     join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid
     where d.deptype = 'a' and s.relname not like 'okm%' order by 1`,
  );
  return rows.map((row) => String(row.link));
}

async function must(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}\n${ran.out}`);
  return ran.out;
}

/** `generate`, acknowledging each destructive step it names, as a person would. */
async function generate(project: LoopProject, name: string): Promise<void> {
  const first = await project.run("generate", name, "--drop-and-add");
  if (first.status === 0) return;
  const codes = new Set([...first.out.matchAll(/^error (OKM\d+) step/gm)].map((hit) => hit[1]));
  const acks = [...codes].flatMap((code) => ["--ack", `${String(code)}=test`]);
  await must(project, "generate", name, "--drop-and-add", ...acks);
}

async function inProject(
  item: Case,
  run: (project: LoopProject, url: string) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    if (item.roles === true) {
      for (const role of ["migrator", "app"]) {
        await query(database.url, `create role okm_seqdrop_${role}`).catch(() => undefined);
      }
      await query(database.url, "alter schema public owner to okm_seqdrop_migrator");
      await query(
        database.url,
        "grant pg_read_all_data, pg_write_all_data to okm_seqdrop_migrator",
      );
      const [row] = await query(database.url, "select current_database() as name");
      await query(
        database.url,
        `grant create on database "${String(row?.name)}" to okm_seqdrop_migrator`,
      );
    }
    await withLoopProject(
      database.url,
      item.from,
      (project) => run(project, database.url),
      item.roles === true ? ROLES : undefined,
    );
  } finally {
    await database.close();
  }
}

/** The snapshots as a release without the `ownedBy` record wrote them. */
function forgetOwners(project: LoopProject): void {
  const directory = join(project.dir, "migrations");
  for (const file of readdirSync(directory)) {
    if (!file.endsWith(".catalog.json")) continue;
    const path = join(directory, file);
    const text = readFileSync(path, "utf8");
    writeFileSync(path, text.replaceAll(/,"ownedBy":("none"|\{[^}]*\})/g, ""));
  }
}

async function migrate(item: Case, old: boolean): Promise<void> {
  await inProject(item, async (project, url) => {
    await must(project, "generate", "init");
    await must(project, "migrate", "apply");
    const steps = [...(item.between === undefined ? [] : [item.between]), item.to];
    for (const [index, next] of steps.entries()) {
      if (old) forgetOwners(project);
      project.write(next);
      await generate(project, `step${String(index)}`);
      await must(project, "migrate", "apply");
    }
    expect(await sequences(url), item.name).toEqual([...item.left]);
    expect(await must(project, "check"), item.name).not.toContain("drift");
    await must(project, "migrate", "verify");
    expect(await must(project, "generate", "again"), item.name).toContain("no changes");
  });
}

postgresTest(
  gate,
  "a database provisioned from the snapshot owns what the migrations owned",
  async () => {
    const item = CASES.find((one) => one.name.startsWith("a sequence its column no longer"));
    if (item === undefined) throw new Error("case");
    const second = await createIsolatedDatabase();
    try {
      await inProject(item, async (project, url) => {
        await must(project, "generate", "init");
        await must(project, "migrate", "apply");
        await generateAfter(project, item.between ?? "", "step0");
        await must(project, "migrate", "apply");
        const config = join(project.dir, "okmodel.config.ts");
        const first = readFileSync(config, "utf8");
        const point = (to: string): void =>
          writeFileSync(config, first.replace("process.env.DATABASE_URL!", JSON.stringify(to)));
        point(second.url);
        await must(project, "migrate", "apply");
        expect(await owners(second.url)).toEqual(await owners(url));
        expect(await owners(url)).toEqual(["ev_seq_seq ev.seq"]);
        await generateAfter(project, item.to, "step1");
        for (const target of [url, second.url]) {
          point(target);
          await must(project, "migrate", "apply");
          expect(await sequences(target)).toEqual([]);
        }
      });
    } finally {
      await second.close();
    }
  },
  120_000,
);

async function generateAfter(project: LoopProject, next: string, name: string): Promise<void> {
  project.write(next);
  await generate(project, name);
}

async function push(item: Case): Promise<void> {
  await inProject(item, async (project, url) => {
    await must(project, "push");
    for (const next of [...(item.between === undefined ? [] : [item.between]), item.to]) {
      project.write(next);
      await must(project, "push", "--allow-data-loss");
    }
    expect(await sequences(url), item.name).toEqual([...item.left]);
    expect(await must(project, "push"), item.name).toContain("no changes");
  });
}

for (const item of CASES) {
  postgresTest(gate, `generate, ${item.name}`, () => migrate(item, false), 120_000);
  postgresTest(
    gate,
    `generate over old snapshots, ${item.name}`,
    () => migrate(item, true),
    120_000,
  );
  postgresTest(gate, `push, ${item.name}`, () => push(item), 120_000);
}

postgresTest(
  gate,
  "generate refuses when another table still reads a sequence that goes with its owner",
  async () => {
    const item: Case = {
      name: "stranded",
      from: program(`${ev("sequence().column()")}\n${reads(BARE)}`, "tables: [keep, ev, log]"),
      to: program(reads(BARE), "tables: [keep, log]"),
      left: [],
    };
    await inProject(item, async (project) => {
      await must(project, "generate", "init");
      project.write(item.to);
      const ran = await project.run("generate", "next");
      expect(ran.status).not.toBe(0);
      expect(ran.out).toContain("OKM1821");
      expect(ran.out).toContain("log.n");
      expect(ran.out).toContain("ev_seq_seq");
    });
  },
  120_000,
);

/** A sequence that goes with its column in PostgreSQL, set up by `sql` after the first push. */
type Attached = {
  readonly name: string;
  /** The table the first push makes, and `undefined` when `sql` makes it. */
  readonly pushed?: string;
  readonly sql: readonly string[];
  /** The sequence those statements leave. */
  readonly sequence: string;
  /** The table's name once they have run. */
  readonly table: string;
  /** Its columns other than the one with the sequence. */
  readonly rest: string;
};

const IDENTITY = {
  pushed: `const ev = table("ev", { seq: t.identity(), note: t.text() });`,
  table: "ev",
  rest: "note: t.text()",
};

const ATTACHED: readonly Attached[] = [
  { name: "an identity column", ...IDENTITY, sql: [], sequence: "public.ev_seq_seq" },
  {
    name: "an identity column with its own sequence name",
    ...IDENTITY,
    sql: ["alter sequence ev_seq_seq rename to weird_s"],
    sequence: "public.weird_s",
  },
  {
    name: "an identity column of a renamed table",
    ...IDENTITY,
    sql: ["alter table ev rename to moved"],
    sequence: "public.ev_seq_seq",
    table: "moved",
  },
  {
    name: "a serial column",
    sql: ["create table ev (id text primary key, seq serial)"],
    sequence: "public.ev_seq_seq",
    table: "ev",
    rest: "id: t.text().primaryKey()",
  },
];

async function pushAttached(item: Attached, keeps: boolean): Promise<void> {
  const from = item.pushed === undefined ? GONE : program(item.pushed, WITH_EV);
  const to = keeps
    ? program(`const ev = table("${item.table}", { ${item.rest} });`, "tables: [keep, ev]")
    : GONE;
  await inProject({ name: item.name, from, to, left: [] }, async (project, url) => {
    await must(project, "push");
    for (const text of item.sql) await query(url, text);
    expect(await sequences(url), item.name).toEqual([item.sequence]);
    project.write(to);
    await must(project, "push", "--allow-data-loss");
    expect(await sequences(url), item.name).toEqual([]);
    expect(await must(project, "push"), item.name).toContain("no changes");
  });
}

for (const item of ATTACHED) {
  for (const keeps of [true, false]) {
    postgresTest(
      gate,
      `push, ${item.name}: the ${keeps ? "column" : "table"} goes`,
      () => pushAttached(item, keeps),
      120_000,
    );
  }
}
