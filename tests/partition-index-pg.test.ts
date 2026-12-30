/**
 * Indexes of a table that is already partitioned and holds rows, through the CLI.
 *
 * PostgreSQL has no concurrent build and no concurrent drop for the index of a partitioned table.
 * So an add is a parent index `on only`, a concurrent build on each partition, and an attach, and a
 * drop is a plain `drop index`. A build that stops goes on from the indexes that are there.
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { type LoopProject, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Shape = {
  readonly namespace?: string;
  /** `feb` is partitioned again. */
  readonly sub?: boolean;
  readonly external?: boolean;
  /** Months relative to now with this `retain` action, in place of the two fixed partitions. */
  readonly retain?: "drop" | "detach";
};

const PLAIN = `index(c.code).name("ev_plain")`;
const UNIQUE = `index(c.code, c.at, c.kind).unique().name("ev_unique")`;
const PARTIAL = `index(c.id).where({ kind: "a" }).name("ev_partial")`;
const EXPRESSION = `index(lower(col<string>("code"))).name("ev_expr")`;
/** `ev_plain` on another column. */
const CHANGED = `index(c.id, c.code).name("ev_plain")`;

function month(offset: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1))
    .toISOString()
    .slice(0, 10);
}

function partitions(shape: Shape): string {
  if (shape.retain !== undefined) {
    return `partition: partition({ by: "range", key: "at", width: "month", timeZone: "UTC", origin: "${month(-4)}", ahead: 1, retain: { for: "3 months", then: "${shape.retain}" } }),`;
  }
  if (shape.external === true) {
    return `partition: partition({ by: "range", key: "at", timeZone: "UTC", children: "external" }),`;
  }
  const sub =
    shape.sub === true
      ? `, partition: partition({ by: "list", key: "kind" }), partitions: { a: { in: ["a"] }, other: { default: true } }`
      : "";
  return `partition: partition({ by: "range", key: "at", timeZone: "UTC" }),
    partitions: {
      jan: { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" },
      feb: { from: "2026-02-01T00:00:00Z", to: "2026-03-01T00:00:00Z"${sub} },
    },`;
}

function source(indexes: readonly string[], shape: Shape = {}): string {
  return `import { index, schema, table, t } from "okmodel/pg";
import { col, lower } from "okmodel/expr";
import { partition } from "okmodel/pg/partition";

const ev = table(
  "ev",
  { id: t.integer(), at: t.timestamptz(), kind: t.text(), code: t.text() },
  {
    ${shape.namespace === undefined ? "" : `namespace: "${shape.namespace}",`}
    primaryKey: ["id", "at", "kind"],
    indexes: (c) => [${indexes.join(", ")}],
    ${partitions(shape)}
  },
);

void [index, col, lower];
export default schema({ tables: [ev] });
`;
}

async function values(url: string, text: string): Promise<string[]> {
  const sql = openPostgres(url);
  try {
    const found = (await sql.unsafe(text)) as unknown as Record<string, unknown>[];
    return found.map((row) => Object.values(row).map(String).join(" "));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Runs `okm` and throws its output when it fails. */
async function ok(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}\n${ran.out}`);
  return ran.out;
}

async function refused(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status === 0) throw new Error(`okm ${argv.join(" ")} passed\n${ran.out}`);
  return ran.out;
}

const ROWS = `insert into ev (id, at, kind, code) values
  (1, '2026-01-10Z', 'a', 'x'), (2, '2026-01-11Z', 'b', 'y'),
  (3, '2026-02-10Z', 'a', 'x'), (4, '2026-02-11Z', 'b', 'y')`;

async function withProject(
  shape: Shape,
  fn: (project: LoopProject, url: string) => Promise<void>,
  options: {
    readonly push?: boolean;
    readonly indexes?: readonly string[];
    /** Extra `defineConfig` keys. */
    readonly config?: string;
    /** Where the config places a table with no `namespace` of its own. */
    readonly placed?: string;
  } = {},
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await withLoopProject(
      database.url,
      source(options.indexes ?? [], shape),
      async (project) => {
        if (options.push === true) await ok(project, "push");
        else {
          await ok(project, "generate", "init");
          await ok(project, "migrate", "apply");
        }
        if (shape.retain !== undefined) {
          const rows = [0, -1].map(
            (offset) => `(${String(9 + offset)}, '${month(offset)}Z', 'a', 'x')`,
          );
          await seedRows(database.url, [
            `insert into ev (id, at, kind, code) values ${rows.join(", ")}`,
          ]);
        } else if (shape.external !== true) {
          await seedRows(database.url, [
            ROWS.replace("into ev", `into "${shape.namespace ?? options.placed ?? "public"}".ev`),
          ]);
        }
        await fn(project, database.url);
      },
      options.config,
    );
  } finally {
    await database.close();
  }
}

/** The text of the migration file `okm generate <name>` wrote. */
function written(project: LoopProject, name: string): string {
  const directory = join(project.dir, "migrations");
  const file = readdirSync(directory).find((item) => item.endsWith(`_${name}.sql`));
  if (file === undefined) throw new Error(`no migration ${name}`);
  return readFileSync(join(directory, file), "utf8");
}

/** The statements of a file, without the headers. */
function statements(text: string): string[] {
  return text.split("\n").filter((line) => line !== "" && !line.startsWith("--"));
}

async function generate(project: LoopProject, name: string, unique = false): Promise<string> {
  await ok(project, "generate", name, ...(unique ? ["--ack", "OKM1529=the rows are unique"] : []));
  return written(project, name);
}

/** Every index named by the schema is valid on the parent and on each partition of the tree. */
async function expectIndexes(
  url: string,
  names: readonly string[],
  namespace = "public",
): Promise<void> {
  const tree = `pg_partition_tree('"${namespace}".ev')`;
  expect(
    await values(
      url,
      `select i.relname from pg_index x join pg_class i on i.oid = x.indexrelid
       where x.indrelid = '"${namespace}".ev'::regclass and not x.indisprimary and x.indisvalid order by 1`,
    ),
  ).toEqual([...names].sort());
  // No partition has an index that is invalid or that the parent does not have.
  expect(
    await values(
      url,
      `select i.relname from pg_index x join pg_class i on i.oid = x.indexrelid
       where x.indrelid in (select relid from ${tree} where level > 0)
         and (not x.indisvalid or not exists (select 1 from pg_inherits h where h.inhrelid = i.oid))`,
    ),
  ).toEqual([]);
  const [counts] = await values(
    url,
    `select (select count(*) from ${tree} where level > 0) * ${String(names.length)},
       (select count(*) from pg_index x where not x.indisprimary
          and x.indrelid in (select relid from ${tree} where level > 0))`,
  );
  const [wanted, found] = (counts ?? "").split(" ");
  expect(found).toBe(wanted ?? "");
}

/** Each step of the life of the indexes: what the schema declares after it. */
const LIFE: readonly (readonly string[])[] = [
  [PLAIN],
  [PLAIN, UNIQUE],
  [PLAIN, UNIQUE, PARTIAL],
  [PLAIN, UNIQUE, PARTIAL, EXPRESSION],
  [CHANGED, UNIQUE, PARTIAL, EXPRESSION],
  [UNIQUE, PARTIAL, EXPRESSION],
  [PARTIAL, EXPRESSION],
  [EXPRESSION],
  [],
];

const namesOf = (indexes: readonly string[]): string[] =>
  indexes.map((text) => /name\("([^"]+)"\)/.exec(text)?.[1] ?? "");

for (const [label, shape] of [
  ["a table in public", {}],
  ["a table in a namespace", { namespace: "app" }],
  ["a sub-partitioned table", { sub: true }],
  ["a table retain dropped a partition of", { retain: "drop" }],
  ["a table retain detached a partition of", { retain: "detach" }],
] as const satisfies readonly (readonly [string, Shape])[]) {
  postgresTest(
    gate,
    `${label}: each kind of index is added, changed, and dropped by migrations`,
    async () => {
      await withProject(shape, async (project, url) => {
        const retain = "retain" in shape;
        const namespace = "namespace" in shape ? shape.namespace : "public";
        const old = `ev_${month(-4).slice(0, 7).replace("-", "_")}`;
        if (retain) await ok(project, "partitions", "maintain", "ev", "--allow-protected");
        let step = 0;
        for (const indexes of LIFE) {
          step += 1;
          project.write(source(indexes, shape));
          const file = await generate(
            project,
            `s${String(step)}`,
            indexes.length === 2 && step === 2,
          );
          expect(file).not.toContain("drop index concurrently");
          const adds = file.includes("on only");
          if (step >= 6) expect(statements(file)).toHaveLength(1);
          if (step >= 6) expect(file).toContain("-- lock: ACCESS EXCLUSIVE");
          const applied = await ok(project, "migrate", "apply");
          expect(applied.includes(`skipped the steps on ${old}`)).toBe(retain && adds);
          await expectIndexes(url, namesOf(indexes), namespace);
          await ok(project, "check");
          expect(await ok(project, "generate", "none")).toContain("no changes");
        }
        await ok(project, "migrate", "verify");
      });
    },
    240_000,
  );

  postgresTest(
    gate,
    `${label}: push does the same`,
    async () => {
      await withProject(
        shape,
        async (project, url) => {
          if ("retain" in shape) {
            await ok(project, "partitions", "maintain", "ev", "--allow-protected");
          }
          for (const indexes of LIFE) {
            project.write(source(indexes, shape));
            await ok(project, "push");
            await expectIndexes(
              url,
              namesOf(indexes),
              "namespace" in shape ? shape.namespace : "public",
            );
            await ok(project, "check");
          }
        },
        { push: true },
      );
    },
    240_000,
  );
}

for (const [label, shape, namespace, config] of [
  ["public", {}, "public", undefined],
  ["the config namespace", {}, "app", `namespace: "app"`],
  ["a table's own namespace", { namespace: "shop" }, "shop", undefined],
] as const) {
  postgresTest(
    gate,
    `${label}: a partition made before apply gets the new index`,
    async () => {
      await withProject(
        shape,
        async (project, url) => {
          project.write(source([PLAIN], shape));
          await generate(project, "add");
          await seedRows(url, [
            `create table "${namespace}".ev_mar partition of "${namespace}".ev
             for values from ('2026-03-01Z') to ('2026-04-01Z')`,
          ]);
          await ok(project, "migrate", "apply");
          await expectIndexes(url, ["ev_plain"], namespace);
          await ok(project, "check");
        },
        { placed: namespace, ...(config === undefined ? {} : { config }) },
      );
    },
    240_000,
  );
}

postgresTest(
  gate,
  "a renamed index frees its names, and storage and comment changes end with check ok",
  async () => {
    await withProject({ sub: true }, async (project, url) => {
      const steps = [
        [PLAIN],
        [PLAIN.replace("ev_plain", "ev_expr")],
        [PLAIN.replace("ev_plain", "ev_expr"), CHANGED],
        [`${PLAIN}.with({ fillfactor: 70 })`],
        [`${PLAIN}.with({ fillfactor: 80 }).comment("codes")`],
      ];
      for (const [step, indexes] of steps.entries()) {
        project.write(source(indexes, { sub: true }));
        const file = await generate(project, `s${String(step)}`);
        if (step === 1) {
          expect(file).toContain("rename to");
          expect(file).not.toContain("create index");
        }
        await ok(project, "migrate", "apply");
        await expectIndexes(url, namesOf(indexes));
        await ok(project, "check");
      }
      await ok(project, "migrate", "verify");
    });
  },
  240_000,
);

/** What 0.12.4 left: the file says `concurrently`, the step is recorded, and the index is there. */
async function recordUndropped(project: LoopProject, url: string): Promise<void> {
  project.write(source([]));
  const path = join(project.dir, "migrations");
  await generate(project, "gone");
  const file = readdirSync(path).find((name) => name.endsWith("_gone.sql")) ?? "";
  writeFileSync(
    join(path, file),
    written(project, "gone")
      .replace("drop index ", "drop index concurrently ")
      .replace(
        "-- lock: ACCESS EXCLUSIVE",
        "-- lock: SHARE UPDATE EXCLUSIVE\n-- transactional: false",
      ),
  );
  const before = await values(url, "select count(*) from okm_history");
  const failed = await refused(project, "migrate", "apply");
  expect(failed).toContain('cannot drop partitioned index "ev_plain" concurrently');
  expect(failed).toContain('Run drop index "public"."ev_plain", then run apply again');
  // The refused step is not in the history, and the index is there.
  expect(await values(url, "select count(*) from okm_history")).toEqual(before);
  await expectIndexes(url, ["ev_plain"]);
}

postgresTest(
  gate,
  "a drop 0.12.4 recorded and did not run is named by check, and generate plans one that works",
  async () => {
    for (const again of [false, true]) {
      await withProject(
        {},
        async (project, url) => {
          await recordUndropped(project, url);
          // 0.12.4 recorded the refused step as applied.
          await seedRows(url, ["alter index ev_plain rename to ev_kept"]);
          await ok(project, "migrate", "apply");
          await seedRows(url, ["alter index ev_kept rename to ev_plain"]);
          const found = await refused(project, "check");
          expect(found).toContain('drop index "public"."ev_plain"');
          expect(found).toContain("run okm generate");
          // The same name can be declared again before the old index is gone.
          const indexes = again ? [CHANGED] : [];
          project.write(source(indexes));
          const file = await generate(project, "repair");
          expect(statements(file)[0]).toBe('drop index if exists "public"."ev_plain";');
          if (!again) {
            expect(statements(file)).toHaveLength(1);
            // The pending file already has the drop.
            expect(await ok(project, "generate", "twice")).toContain("no changes");
          }
          await ok(project, "migrate", "apply");
          await expectIndexes(url, namesOf(indexes));
          await ok(project, "check");
          await ok(project, "migrate", "verify");
          expect(await ok(project, "generate", "none")).toContain("no changes");
        },
        { indexes: [PLAIN] },
      );
    }
  },
  240_000,
);

postgresTest(
  gate,
  "after the drop by hand that the failure names, apply records the refused step",
  async () => {
    await withProject(
      {},
      async (project, url) => {
        await recordUndropped(project, url);
        await seedRows(url, ['drop index "public"."ev_plain"']);
        await ok(project, "migrate", "apply");
        await expectIndexes(url, []);
        await ok(project, "check");
      },
      { indexes: [PLAIN] },
    );
  },
  240_000,
);

postgresTest(
  gate,
  "a drop the server refuses for another reason fails and records nothing",
  async () => {
    await withProject(
      {},
      async (project, url) => {
        // The foreign key depends on the unique index.
        await seedRows(url, [
          "create schema other",
          `create table other.uses (code text, at timestamptz, kind text,
             foreign key (code, at, kind) references public.ev (code, at, kind))`,
        ]);
        project.write(source([]));
        await generate(project, "gone");
        const before = await values(url, "select count(*) from okm_history");
        expect(await refused(project, "migrate", "apply")).toContain("depend");
        expect(await values(url, "select count(*) from okm_history")).toEqual(before);
        await expectIndexes(url, ["ev_unique"]);
        await seedRows(url, ["drop table other.uses"]);
        await ok(project, "migrate", "apply");
        await expectIndexes(url, []);
        await ok(project, "check");
      },
      { indexes: [UNIQUE] },
    );
  },
  240_000,
);

/** A row that stops the unique build on one partition, and the statement that removes it. */
const duplicateIn = (month: "01" | "02"): string =>
  `insert into ev (id, at, kind, code) values (5, '2026-${month}-10Z', 'a', 'x')`;
const REPAIR = `delete from ev where id = 5`;

for (const sub of [false, true]) {
  postgresTest(
    gate,
    `a build that stopped goes on where it was, ${sub ? "sub-partitioned" : "one level"}`,
    async () => {
      const shape: Shape = { sub };
      await withProject(shape, async (project, url) => {
        await seedRows(url, [duplicateIn("02")]);
        project.write(source([UNIQUE], shape));
        await generate(project, "add", true);
        await refused(project, "migrate", "apply");
        const jan = () => values(url, "select 'ev_jan_ev_unique'::regclass::oid");
        const built = await jan();
        const found = await refused(project, "check");
        expect(found).toContain('Index "public"."ev_unique" is INVALID');
        expect(found).toContain("Run okm migrate apply");
        expect(found).not.toContain("drop index");
        // A push would take the names the migration's next steps use.
        expect(await refused(project, "push")).toContain("Run okm migrate apply");
        await seedRows(url, [REPAIR]);
        await ok(project, "migrate", "apply");
        expect(await jan()).toEqual(built);
        await expectIndexes(url, ["ev_unique"]);
        await ok(project, "check");
        await ok(project, "migrate", "verify");
      });
      await withProject(
        shape,
        async (project, url) => {
          await seedRows(url, [duplicateIn("01")]);
          project.write(source([UNIQUE], shape));
          await refused(project, "push");
          const [built] = await values(url, "select 'ev_feb_ev_unique'::regclass::oid");
          expect(await refused(project, "check")).toContain("okm push");
          await seedRows(url, [REPAIR]);
          await ok(project, "push");
          expect(await values(url, "select 'ev_feb_ev_unique'::regclass::oid")).toEqual([
            built ?? "",
          ]);
          await expectIndexes(url, ["ev_unique"]);
          await ok(project, "check");
          // An unfinished index the schema no longer has is dropped.
          await seedRows(url, [
            "create index ev_plain on only ev (code)",
            "create index ev_jan_ev_plain on ev_jan (code)",
            "alter index ev_plain attach partition ev_jan_ev_plain",
          ]);
          await ok(project, "push");
          await expectIndexes(url, ["ev_unique"]);
          // Another definition replaces it, with the index that was not attached.
          await seedRows(url, [
            "create index ev_plain on only ev (code)",
            "create index ev_jan_ev_plain on ev_jan (code)",
          ]);
          project.write(source([UNIQUE, CHANGED], shape));
          await ok(project, "push");
          await expectIndexes(url, ["ev_plain", "ev_unique"]);
          await ok(project, "check");
        },
        { push: true },
      );
    },
    240_000,
  );
}

postgresTest(
  gate,
  "a child index that is built, not recorded, and not attached is adopted for each kind of index",
  async () => {
    for (const indexes of [[PLAIN], [PARTIAL], [EXPRESSION]]) {
      await withProject({}, async (project, url) => {
        project.write(source(indexes));
        const [only = "", child = ""] = statements(await generate(project, "add"));
        expect(only).toContain("on only");
        const name = /"(ev_jan_[^"]+)"/.exec(child)?.[1] ?? "";
        // Stop the run right after the first child build: its marker stays, its history row does not.
        await seedRows(url, [
          `create function stop() returns trigger language plpgsql as $$ begin raise exception 'stopped'; end $$`,
          `create trigger stop before insert on okm_history for each row when (new.step_index = 1) execute function stop()`,
        ]);
        await refused(project, "migrate", "apply");
        await seedRows(url, ["drop trigger stop on okm_history", "drop function stop()"]);
        const oid = () => values(url, `select '${name}'::regclass::oid`);
        const built = await oid();
        await ok(project, "migrate", "apply");
        expect(await oid()).toEqual(built);
        await expectIndexes(url, namesOf(indexes));
        await ok(project, "check");
      });
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a partition made after generate gets the index too, and external partitions take one statement",
  async () => {
    await withProject({}, async (project, url) => {
      project.write(source([PLAIN]));
      await generate(project, "add");
      await seedRows(url, [
        "create table ev_mar partition of ev for values from ('2026-03-01Z') to ('2026-04-01Z')",
      ]);
      await ok(project, "migrate", "apply");
      await expectIndexes(url, ["ev_plain"]);
    });
    const external: Shape = { external: true };
    await withProject(external, async (project, url) => {
      await seedRows(url, [
        "create table ev_x partition of ev for values from ('2026-01-01Z') to ('2026-02-01Z')",
        "create table ev_y partition of ev for values from ('2026-02-01Z') to ('2026-03-01Z')",
        ROWS,
      ]);
      project.write(source([PLAIN], external));
      // This one builds under its lock, so the lint still asks.
      expect(await refused(project, "generate", "add")).toContain("OKM1534");
      await ok(project, "generate", "add", "--ack", "OKM1534=the table is small");
      expect(written(project, "add")).toContain("-- weight: blocking");
      await ok(project, "migrate", "apply");
      await expectIndexes(url, ["ev_plain"]);
      await ok(project, "check");
      project.write(source([], external));
      await generate(project, "gone");
      await ok(project, "migrate", "apply");
      await expectIndexes(url, []);
      await ok(project, "check");
    });
  },
  240_000,
);

for (const [label, from, to] of [
  ["dropped", [PLAIN], []],
  ["added", [], [PLAIN]],
  ["replaced under a new name", [PLAIN], [PARTIAL]],
  ["changed under its name", [PLAIN], [CHANGED]],
] as const) {
  postgresTest(
    gate,
    `an index is ${label} by the migration that partitions its table`,
    async () => {
      const plain = (indexes: readonly string[]): string =>
        source(indexes).replace(partitions({}), "");
      const database = await createIsolatedDatabase();
      try {
        await withLoopProject(database.url, plain(from), async (project) => {
          await ok(project, "generate", "init");
          await ok(project, "migrate", "apply");
          await seedRows(database.url, [
            "insert into ev (id, at, kind, code) values (1, '2026-01-10Z', 'a', 'x')",
          ]);
          project.write(source(to));
          await generate(project, "convert");
          await ok(project, "migrate", "apply");
          await expectIndexes(database.url, namesOf(to));
          await ok(project, "check");
          await ok(project, "migrate", "verify");
        });
      } finally {
        await database.close();
      }
    },
    240_000,
  );
}
