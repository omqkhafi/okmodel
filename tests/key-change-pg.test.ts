/**
 * A changed primary key or `unique` on a table with rows, through the CLI.
 *
 * The new index is built concurrently under a temporary name while the old key
 * still stands, and one `alter table` swaps the constraints. So no session sees
 * the table without its key, and a build that fails leaves the old one.
 */

import { expect } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { cleanEnv } from "./cli-output-harness.js";
import { type LoopProject, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const cli = join(import.meta.dir, "..", "src/tooling/cli.ts");

type Shape = {
  readonly seq?: "t.integer()" | "t.identity()";
  readonly options: string;
  /** Adds `items`, whose foreign key reads `notes`. */
  readonly child?: "seq" | "orgId, seq";
};

function source(shape: Shape): string {
  const columns = JSON.stringify(shape.child?.split(", "));
  const child =
    shape.child === undefined
      ? ""
      : `const items = table(
  "items",
  { id: t.integer().primaryKey(), orgId: t.integer(), seq: t.integer() },
  {
    foreignKeys: () => ({
      items_notes: { columns: ${columns}, references: { table: "notes", columns: ${columns} } },
    }),
  },
);
`;
  return `import { schema, table, t } from "okmodel/pg";

const notes = table(
  "notes",
  { orgId: t.integer(), seq: ${shape.seq ?? "t.integer()"}, code: t.text() },
  { ${shape.options} },
);
${child}
export default schema({ tables: [notes${shape.child === undefined ? "" : ", items"}] });
`;
}

const ONE = `primaryKey: ["seq"]`;
const TWO = `primaryKey: ["orgId", "seq"]`;

const SEED = `insert into notes ("orgId", seq, code)
  select g % 3, g, 'c' || g from generate_series(1, 200) g`;
const SEED_IDENTITY = `insert into notes ("orgId", code)
  select g % 3, 'c' || g from generate_series(1, 200) g`;

const DIGEST = `select md5(string_agg(n::text, '|' order by seq, "orgId")) from notes n`;

/** Each key of `notes`, as the server prints it. */
const KEYS = `select string_agg(conname || ' ' || pg_get_constraintdef(oid), '; ' order by conname)
  from pg_constraint where conrelid = 'notes'::regclass and contype in ('p', 'u')`;

/** Each index of `notes`, a failed build included. */
const INDEXES = `select string_agg(c.relname, ',' order by c.relname)
  from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = 'notes'::regclass`;

async function scalar(url: string, text: string): Promise<string> {
  const sql = openPostgres(url);
  try {
    const found = (await sql.unsafe(text)) as unknown as Record<string, string | null>[];
    return String(Object.values(found[0] ?? {})[0] ?? "");
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function ok(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}\n${ran.out}`);
  return ran.out;
}

/** Applies `shape` to an empty database, seeds it, and hands over the project. */
async function withSeeded(
  shape: Shape,
  seed: string,
  fn: (project: LoopProject, url: string) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await withLoopProject(database.url, source(shape), async (project) => {
      await ok(project, "generate", "init");
      await ok(project, "migrate", "apply");
      await seedRows(database.url, [seed]);
      await fn(project, database.url);
    });
  } finally {
    await database.close();
  }
}

/** The migration `generate` wrote last. */
function lastMigration(project: LoopProject): { readonly path: string; readonly text: string } {
  const directory = join(project.dir, "migrations");
  const file = readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .at(-1);
  if (file === undefined) throw new Error("no migration");
  const path = join(directory, file);
  return { path, text: readFileSync(path, "utf8") };
}

/** The statements of a migration that change a constraint or build an index. */
function keySteps(text: string): readonly string[] {
  return text
    .split("\n")
    .filter((line) => /^(?:alter table|create unique index)/.test(line))
    .map((line) => line.replaceAll('"public".', ""));
}

/** `generate`, `apply`, `check`, `migrate verify`, and the same rows. */
async function change(
  project: LoopProject,
  url: string,
  next: Shape,
  ...ack: string[]
): Promise<readonly string[]> {
  const before = await scalar(url, DIGEST);
  project.write(source(next));
  await ok(project, "generate", ...ack);
  const steps = keySteps(lastMigration(project).text);
  await ok(project, "migrate", "apply");
  await ok(project, "check");
  await ok(project, "migrate", "verify");
  expect(await scalar(url, DIGEST)).toBe(before);
  return steps;
}

const ACK = ["--ack", "OKM1528=the columns are unique already"];

postgresTest(
  gate,
  "one column to two is one swap with no acknowledgement",
  async () => {
    await withSeeded({ options: ONE }, SEED, async (project, url) => {
      expect(await change(project, url, { options: TWO })).toEqual([
        'create unique index concurrently "notes_pkey_okmnew" on "notes" ("orgId", "seq");',
        'alter table "notes" drop constraint "notes_pkey", add constraint "notes_pkey" primary key using index "notes_pkey_okmnew";',
      ]);
      expect(await scalar(url, KEYS)).toBe('notes_pkey PRIMARY KEY ("orgId", seq)');
      expect(await scalar(url, INDEXES)).toBe("notes_pkey");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "two columns to one is one swap, and drop not null waits for it",
  async () => {
    await withSeeded({ options: TWO }, SEED, async (project, url) => {
      project.write(source({ options: ONE }));
      const refused = await project.run("generate");
      expect(refused.out).toContain("OKM1528");
      const steps = await change(project, url, { options: ONE }, ...ACK);
      expect(steps[1]).toStartWith('alter table "notes" drop constraint "notes_pkey", add');
      expect(await scalar(url, KEYS)).toBe("notes_pkey PRIMARY KEY (seq)");
      expect(await scalar(url, INDEXES)).toBe("notes_pkey");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a renamed unique that changes its columns is one swap",
  async () => {
    const first = `${ONE}, unique: { notes_code: ["code"] }`;
    const next = `${ONE}, unique: { notes_org_code: ["orgId", "code"] }`;
    await withSeeded({ options: first }, SEED, async (project, url) => {
      expect(await change(project, url, { options: next })).toEqual([
        'create unique index concurrently "notes_org_code_okmnew" on "notes" ("orgId", "code");',
        'alter table "notes" drop constraint "notes_code", add constraint "notes_org_code" unique using index "notes_org_code_okmnew";',
      ]);
      expect(await scalar(url, KEYS)).toBe(
        'notes_org_code UNIQUE ("orgId", code); notes_pkey PRIMARY KEY (seq)',
      );
      expect(await scalar(url, INDEXES)).toBe("notes_org_code,notes_pkey");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "an identity key keeps its sequence through the swap",
  async () => {
    const seq = "t.identity()";
    await withSeeded({ seq, options: ONE }, SEED_IDENTITY, async (project, url) => {
      await change(project, url, { seq, options: TWO });
      expect(await scalar(url, KEYS)).toBe('notes_pkey PRIMARY KEY ("orgId", seq)');
      expect(
        await scalar(url, `insert into notes ("orgId", code) values (1, 'z') returning seq`),
      ).toBe("201");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a foreign key that reads the old key is dropped and added with the swap",
  async () => {
    const first: Shape = { options: ONE, child: "seq" };
    await withSeeded(first, SEED, async (project, url) => {
      await seedRows(url, [`insert into items (id, "orgId", seq) values (1, 1, 1)`]);
      const next: Shape = { options: TWO, child: "orgId, seq" };
      const steps = await change(project, url, next);
      const at = steps.findIndex((line) => line.includes("concurrently"));
      expect(steps[at + 1]).toStartWith('alter table "items" drop constraint');
      expect(steps[at + 2]).toStartWith('alter table "notes" drop constraint "notes_pkey", add');
      expect(steps[at + 3]).toStartWith('alter table "items" add constraint');
      expect(
        await scalar(
          url,
          `select count(*) from pg_constraint where conrelid = 'items'::regclass
          and contype = 'f' and convalidated`,
        ),
      ).toBe("1");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a foreign key that stays on the old key refuses the change and leaves no index behind",
  async () => {
    await withSeeded({ options: ONE, child: "seq" }, SEED, async (project, url) => {
      const next = `${TWO}, unique: { notes_seq: ["seq"] }`;
      project.write(source({ options: next, child: "seq" }));
      // The old order, so the build is after the drop: OKM1528.
      await ok(project, "generate", ...ACK);
      const refused = await project.run("migrate", "apply");
      expect(refused.out).toContain("because other objects depend on it");
      expect(await scalar(url, KEYS)).toBe("notes_pkey PRIMARY KEY (seq)");
      expect(await scalar(url, INDEXES)).toBe("notes_pkey");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "the old key refuses a duplicate while the new index is built",
  async () => {
    await withSeeded({ options: ONE }, SEED, async (project, url) => {
      project.write(source({ options: TWO }));
      await ok(project, "generate");
      const holder = openPostgres(url);
      const reserved = await holder.reserve();
      try {
        // An old snapshot and no lock on `notes`: the concurrent build waits for it at its end.
        await reserved.unsafe("begin isolation level repeatable read");
        await reserved.unsafe("select 1");
        const child = Bun.spawn(["bun", cli, "migrate", "apply"], {
          cwd: project.dir,
          env: cleanEnv({ DATABASE_URL: url }),
          stdout: "pipe",
          stderr: "pipe",
        });
        const building = `select count(*) from pg_index where indrelid = 'notes'::regclass
          and indisready and not indisvalid`;
        const deadline = Date.now() + 30_000;
        while ((await scalar(url, building)) !== "1") {
          if (Date.now() > deadline) throw new Error("the index build did not start");
          await Bun.sleep(25);
        }
        // Same `seq` as a stored row, another `orgId`: only the old key refuses it.
        const refused = await scalar(
          url,
          `insert into notes ("orgId", seq, code) values (99, 1, 'twice') returning seq`,
        ).catch((error: unknown) => String(error));
        expect(refused).toContain('unique constraint "notes_pkey"');
        await reserved.unsafe("rollback");
        expect(await child.exited).toBe(0);
      } finally {
        await reserved.unsafe("rollback").catch(() => undefined);
        reserved.release();
        await holder.end({ timeout: 5 });
      }
      await ok(project, "check");
      expect(await scalar(url, KEYS)).toBe('notes_pkey PRIMARY KEY ("orgId", seq)');
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a build that fails leaves the old key, and apply runs again",
  async () => {
    await withSeeded({ options: TWO }, SEED, async (project, url) => {
      await seedRows(url, [`insert into notes ("orgId", seq, code) values (99, 1, 'twice')`]);
      project.write(source({ options: ONE }));
      await ok(project, "generate", ...ACK);
      const failed = await project.run("migrate", "apply");
      expect(failed.status).not.toBe(0);
      expect(await scalar(url, KEYS)).toBe('notes_pkey PRIMARY KEY ("orgId", seq)');
      expect(await scalar(url, INDEXES)).toBe("notes_pkey");
      await seedRows(url, [`delete from notes where "orgId" = 99`]);
      await ok(project, "migrate", "apply");
      await ok(project, "check");
      expect(await scalar(url, KEYS)).toBe("notes_pkey PRIMARY KEY (seq)");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a migration file written in the old order still applies",
  async () => {
    await withSeeded({ options: ONE }, SEED, async (project, url) => {
      project.write(source({ options: TWO }));
      await ok(project, "generate");
      const { path, text } = lastMigration(project);
      // What `generate` wrote before: drop on its own, build under the final name, attach.
      const header = (kind: string, lock: string, extra = ""): string =>
        `-- class: ${kind === "drop-constraint" ? "contract" : "expand"}\n-- kind: ${kind}\n-- action: ddl\n-- lock: ${lock}\n${extra}`;
      const table = '"public"."notes"';
      const old = [
        `${header("drop-constraint", "ACCESS EXCLUSIVE")}alter table ${table} drop constraint "notes_pkey";`,
        `${header("create-index", "SHARE UPDATE EXCLUSIVE", "-- transactional: false\n")}-- okm-allow OKM1528: the columns are unique already\ncreate unique index concurrently "notes_pkey" on ${table} ("orgId", "seq");`,
        `${header("add-constraint", "ACCESS EXCLUSIVE")}alter table ${table} add constraint "notes_pkey" primary key using index "notes_pkey";`,
      ];
      writeFileSync(
        path,
        `${text.slice(0, text.indexOf("\n\n-- class:"))}\n\n${old.join("\n\n")}\n`,
      );
      await ok(project, "migrate", "apply");
      await ok(project, "check");
      expect(await scalar(url, KEYS)).toBe('notes_pkey PRIMARY KEY ("orgId", seq)');
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a table with its own namespace changes its key in that schema",
  async () => {
    await withSeeded(
      { options: `${ONE}, namespace: "app"` },
      SEED.replace("into notes", "into app.notes"),
      async (project, url) => {
        project.write(source({ options: `${TWO}, namespace: "app"` }));
        await ok(project, "generate");
        await ok(project, "migrate", "apply");
        await ok(project, "check");
        expect(await scalar(url, KEYS.replace("'notes'", "'app.notes'"))).toBe(
          'notes_pkey PRIMARY KEY ("orgId", seq)',
        );
      },
    );
  },
  240_000,
);
