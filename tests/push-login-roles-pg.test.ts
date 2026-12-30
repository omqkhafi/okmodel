/**
 * `okm push` and `migrate apply` when the login and the migration role hold different rights.
 *
 * A schema with a view makes push create a scratch schema, which needs CREATE on the database.
 * The migration role usually lacks it, so the login does that part when it can. The ledger is
 * the role's, so a `noinherit` login reads it under `set role`.
 */

import { expect } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { quoteIdent } from "../src/dialects/pg/quote.js";
import { asMigrationRole } from "../src/tooling/migrate/as-role.js";
import { loadMigrations } from "../src/tooling/migrate/files.js";
import { stepSqlHash } from "../src/tooling/migrate/step-engine.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();
const PASSWORD = "loginroles";

type Setup = {
  /** Whether the login owns the database, which gives it CREATE there. */
  readonly ownsDatabase?: boolean;
  /** Whether the login inherits the rights of the migration role. */
  readonly inherit: boolean;
  readonly roleCreates?: boolean;
  readonly program: string;
  /** Config keys beside `roles`. Receives the login URL. */
  readonly config?: (url: string) => string;
};

type Context = {
  readonly project: LoopProject;
  readonly migration: string;
  readonly login: string;
  readonly database: string;
  /** The login URL. */
  readonly url: string;
  readonly rows: (text: string) => Promise<Record<string, unknown>[]>;
  /** Runs `okm` and requires exit 0. */
  readonly run: (...argv: string[]) => Promise<string>;
};

/** An empty database whose `public` the migration role owns, and a login that is its member. */
async function withLogin(setup: Setup, body: (context: Context) => Promise<void>): Promise<void> {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const migration = `login_mig_${suffix}`;
  const app = `login_app_${suffix}`;
  const login = `login_deploy_${suffix}`;
  const created = await createIsolatedDatabase();
  const admin = openPostgres(created.url);
  const database = new URL(created.url).pathname.slice(1);
  try {
    await admin.unsafe(`create role ${quoteIdent(migration)} nologin`);
    await admin.unsafe(`create role ${quoteIdent(app)} nologin`);
    await admin.unsafe(
      `create role ${quoteIdent(login)} login password '${PASSWORD}' ${setup.inherit ? "inherit" : "noinherit"}`,
    );
    await admin.unsafe(`grant ${quoteIdent(migration)} to ${quoteIdent(login)}`);
    await admin.unsafe(`alter schema public owner to ${quoteIdent(migration)}`);
    if (setup.ownsDatabase === true) {
      await admin.unsafe(`alter database ${quoteIdent(database)} owner to ${quoteIdent(login)}`);
    }
    if (setup.roleCreates === true) {
      await admin.unsafe(
        `grant create on database ${quoteIdent(database)} to ${quoteIdent(migration)}`,
      );
    }
    const url = new URL(created.url);
    url.username = login;
    url.password = PASSWORD;
    const roles = `roles: { migration: { name: "${migration}" }, app: { name: "${app}" } }`;
    await withLoopProject(
      url.href,
      setup.program,
      async (project) => {
        await body({
          project,
          migration,
          login,
          database,
          url: url.href,
          rows: async (text) => [...(await admin.unsafe(text))],
          run: async (...argv) => {
            const ran = await project.run(...argv);
            expect(ran.status, ran.out).toBe(0);
            return ran.out;
          },
        });
      },
      setup.config === undefined ? roles : `${roles}, ${setup.config(url.href)}`,
    );
  } finally {
    await admin.end({ timeout: 5 });
    await created.close();
    const cluster = openPostgres();
    try {
      for (const name of [login, app, migration]) {
        await cluster.unsafe(`drop role if exists ${quoteIdent(name)}`);
      }
    } finally {
      await cluster.end({ timeout: 5 });
    }
  }
}

/** `notes`, with more columns, and a view over `id` and the first of them. */
function program(columns: readonly string[] = [], namespace?: string): string {
  const extra = columns.map((name) => `, ${name}: t.text().nullable()`).join("");
  const placed = namespace === undefined ? "" : `, { namespace: "${namespace}" }`;
  const view =
    columns.length === 0
      ? ""
      : `, views: [view("titled", { tables: [notes] }, (q) => q.notes.find({ select: ["id", "${columns[0] ?? ""}"] }))]`;
  return `import { schema, table, t } from "okmodel/pg";
import { view } from "okmodel/view";

const notes = table("notes", { id: t.integer().primaryKey()${extra} }${placed});

export default schema({ tables: [notes]${view} });
`;
}

/** Pushes a table, then a column and a view, then plans one more column. */
async function pushTwice({ project, migration, rows, run }: Context): Promise<void> {
  await run("push");
  project.write(program(["title"]));
  expect(await run("push")).toContain("applied push-");
  project.write(program(["title", "body"]));
  expect(await run("push", "--dry-run")).toContain("would apply");
  expect(
    await rows(
      "select c.relname, pg_get_userbyid(c.relowner) as owner from pg_class c where c.relname in ('titled', 'okm_history') order by 1",
    ),
  ).toEqual([
    { relname: "okm_history", owner: migration },
    { relname: "titled", owner: migration },
  ]);
  expect(await rows("select nspname from pg_namespace where nspname like 'okm_view%'")).toEqual([]);
}

postgresTest(
  gate,
  "push seals a view as the login when the migration role has no CREATE on the database",
  async () => {
    await withLogin({ ownsDatabase: true, inherit: true, program: program() }, pushTwice);
  },
  120_000,
);

postgresTest(
  gate,
  "push seals a view as the migration role when only that one has CREATE on the database",
  async () => {
    await withLogin({ inherit: false, roleCreates: true, program: program() }, pushTwice);
  },
  120_000,
);

postgresTest(
  gate,
  "push names the missing CREATE on the database and the grant",
  async () => {
    await withLogin(
      { inherit: true, program: program(["title"]) },
      async ({ project, migration, login, database, rows, run }) => {
        const grant = `grant create on database "${database}" to "${login}"`;
        for (const flags of [[], ["--dry-run"]]) {
          const refused = await project.run("push", ...flags);
          expect(refused.status).not.toBe(0);
          expect(refused.out).toContain(
            `neither the login ${login} nor the migration role ${migration} has CREATE on database ${database}`,
          );
          expect(refused.out).toContain(grant);
          expect(refused.out).not.toContain("permission denied");
        }
        await rows(grant);
        await run("push");
      },
    );
  },
  120_000,
);

postgresTest(
  gate,
  "push creates a namespace the migration role may not create, for that role",
  async () => {
    await withLogin(
      {
        ownsDatabase: true,
        inherit: true,
        program: program(["title"], "appns"),
        config: () => `namespace: "appns"`,
      },
      async ({ migration, rows, run }) => {
        await run("push");
        expect(
          await rows(
            "select pg_get_userbyid(nspowner) as owner from pg_namespace where nspname = 'appns'",
          ),
        ).toEqual([{ owner: migration }]);
        expect(await run("push")).toContain("no changes");
      },
    );
  },
  120_000,
);

/** A partitioned table too: apply reads retired partitions from `okm_meta` after it runs. */
function booked(extra = ""): string {
  return `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const notes = table("notes", { id: t.integer().primaryKey()${extra} });
const bookings = table(
  "bookings",
  { id: t.integer(), startsAt: t.timestamptz() },
  {
    primaryKey: ["id", "startsAt"],
    partition: partition({ by: "range", key: "startsAt", width: "month", timeZone: "UTC", origin: "2099-01-01", ahead: 2 }),
  },
);

export default schema({ tables: [notes, bookings] });
`;
}

postgresTest(
  gate,
  "a noinherit login applies twice, reads status, and applies a fleet twice",
  async () => {
    await withLogin(
      {
        inherit: false,
        program: booked(),
        config: (url) => `fleet: { targets: { a00: { url: ${JSON.stringify(url)} } } }`,
      },
      async ({ project, rows, run }) => {
        await run("generate", "init");
        await run("migrate", "apply");
        await run("migrate", "apply");
        expect(await run("migrate", "status")).toContain("current");
        await run("migrate", "apply", "--fleet");
        await run("migrate", "apply", "--fleet");

        // With a step pending, on each path.
        project.write(booked(", title: t.text().nullable()"));
        await run("generate", "title");
        expect(await run("migrate", "status")).toContain("behind");
        await run("migrate", "apply");
        project.write(booked(", title: t.text().nullable(), body: t.text().nullable()"));
        await run("generate", "body");
        await run("migrate", "apply", "--fleet");
        expect(await run("migrate", "status", "--fleet", "--drift")).toContain("current");
        expect(
          await rows(
            "select column_name from information_schema.columns where table_name = 'notes' order by 1",
          ),
        ).toEqual([{ column_name: "body" }, { column_name: "id" }, { column_name: "title" }]);
      },
    );
  },
  180_000,
);

/** A view, a materialized view, and a partitioned table. */
function everything(extra = ""): string {
  return `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";
import { materializedView, view } from "okmodel/view";

const notes = table("notes", { id: t.integer().primaryKey()${extra} });
const bookings = table(
  "bookings",
  { id: t.integer(), startsAt: t.timestamptz() },
  {
    primaryKey: ["id", "startsAt"],
    partition: partition({ by: "range", key: "startsAt", width: "month", timeZone: "UTC", origin: "2099-01-01", ahead: 2 }),
  },
);

export default schema({
  tables: [notes, bookings],
  views: [
    view("titled", { tables: [notes] }, (q) => q.notes.find({ select: ["id"] })),
    materializedView("listed", { tables: [notes] }, (q) => q.notes.find({ select: ["id"] })),
  ],
});
`;
}

postgresTest(
  gate,
  "a noinherit login runs every command on views and partitions",
  async () => {
    await withLogin(
      {
        inherit: false,
        roleCreates: true,
        program: everything(),
        config: (url) => `fleet: { targets: { a00: { url: ${JSON.stringify(url)} } } }`,
      },
      async ({ project, login, migration, database, rows }) => {
        const failures: string[] = [];
        const step = async (...argv: string[]): Promise<void> => {
          const ran = await project.run(...argv);
          if (ran.status !== 0) failures.push(`okm ${argv.join(" ")}\n${ran.out}`);
        };
        await step("generate", "init");
        await step("migrate", "apply");
        await step("check");
        await step("migrate", "status");
        await step("migrate", "status", "--fleet", "--drift");
        await step("migrate", "verify");
        await step("migrate", "verify", "--provision");
        await step("migrate", "plan");
        project.write(everything(", title: t.text().nullable()"));
        await step("generate", "title");
        await step("migrate", "plan");
        await step("migrate", "apply");
        await step("check");
        await step("push", "--dry-run");
        await step("push");
        await step("check");
        await step("doctor");
        expect(failures.join("\n")).toBe("");

        // With neither role able to create, the refusal names both and the grant.
        await rows(`revoke create on database "${database}" from "${migration}"`);
        for (const argv of [["check"], ["migrate", "verify"]]) {
          const refused = await project.run(...argv);
          expect(refused.status).not.toBe(0);
          expect(refused.out).toContain(migration);
          expect(refused.out).toContain(`database ${database}`);
          expect(refused.out.toLowerCase()).toContain("grant create on database");
          expect(refused.out).not.toContain("permission denied");
        }
        const check = await project.run("check");
        expect(check.out).toContain(
          `neither the login ${login} nor the migration role ${migration}`,
        );
      },
    );
  },
  240_000,
);

postgresTest(
  gate,
  "the role is reset after the work, also when it throws",
  async () => {
    await withLogin(
      { inherit: false, program: program() },
      async ({ migration, login, url, rows }) => {
        await rows(`create table held (id integer)`);
        await rows(`alter table held owner to "${migration}"`);
        const sql = openPostgres(url);
        const run = (text: string) => sql.unsafe(text);
        const who = async () =>
          (await sql.unsafe("select current_user::text as name"))[0]?.["name"];
        try {
          const read = async () => sql.unsafe("select count(*)::int as n from held");
          expect((await asMigrationRole(run, migration, read))[0]?.["n"]).toBe(0);
          expect(await who()).toBe(login);
          const failing = asMigrationRole(run, migration, async () => {
            await read();
            throw new Error("after the role was set");
          });
          await expect(failing).rejects.toThrow("after the role was set");
          expect(await who()).toBe(login);
        } finally {
          await sql.end({ timeout: 5 });
        }
      },
    );
  },
  60_000,
);

/** The objects of \x60booked\x60 in place, made by the migration role, with no ledger. */
async function withoutLedger({ migration, rows, run }: Context): Promise<void> {
  await run("generate", "init");
  await run("migrate", "apply");
  await rows("drop table okm_history, okm_meta, okm_steps, okm_backfill");
  expect(
    await rows("select pg_get_userbyid(relowner) as owner from pg_class where relname = 'notes'"),
  ).toEqual([{ owner: migration }]);
}

postgresTest(
  gate,
  "a noinherit login baselines, again too, and the ledger is the migration role's",
  async () => {
    await withLogin({ inherit: false, program: booked() }, async (context) => {
      await withoutLedger(context);
      const { migration, rows, run } = context;
      expect(await run("migrate", "baseline", "--dry-run")).toContain("would baseline");
      expect(await run("migrate", "baseline")).toContain("baselined baselined@");
      expect(await run("migrate", "baseline")).toContain("already baselined");
      expect(
        await rows(
          "select distinct pg_get_userbyid(relowner) as owner from pg_class where relname in ('okm_history', 'okm_meta')",
        ),
      ).toEqual([{ owner: migration }]);
      expect(await run("migrate", "status")).toContain("current");
    });
  },
  180_000,
);

postgresTest(
  gate,
  "a noinherit login resolves a step made by hand, and retries one",
  async () => {
    await withLogin({ inherit: false, program: booked() }, async (context) => {
      await withoutLedger(context);
      const { project, migration, rows, run } = context;
      const [first] = readdirSync(join(project.dir, "migrations"))
        .filter((file) => file.endsWith(".sql"))
        .map((file) => file.slice(0, -".sql".length));
      // The first step of a database with no ledger: resolve creates it.
      const ran = await run("migrate", "resolve", `${first}:0`, "applied");
      expect(ran).toContain(`recorded ${first}:0`);
      expect(
        await rows(
          "select distinct pg_get_userbyid(relowner) as owner from pg_class where relname in ('okm_history', 'okm_meta')",
        ),
      ).toEqual([{ owner: migration }]);

      // And the rest of the file, where the ledger is already there.
      const count = loadMigrations(join(project.dir, "migrations"))[0]!.steps.length;
      for (let index = 1; index < count; index += 1) {
        await run("migrate", "resolve", `${String(first)}:${String(index)}`, "applied");
      }
      expect(await run("migrate", "status")).toContain("current");

      // A committed step left in flight is marked for a retry.
      project.write(booked(", title: t.text().nullable()"));
      await run("generate", "title");
      const next = readdirSync(join(project.dir, "migrations"))
        .filter((file) => file.endsWith("_title.sql"))
        .map((file) => file.slice(0, -".sql".length))[0];
      const [step] = loadMigrations(join(project.dir, "migrations")).at(-1)!.steps;
      await rows(
        `insert into okm_steps (migration_id, step_index, kind, sql_hash, state, attempt, started_at) values ('${String(next)}', 0, 'add-column', '${stepSqlHash(step!.sql)}', 'started', 1, now())`,
      );
      expect(await run("migrate", "resolve", `${String(next)}:0`, "retry")).toContain("retry");
      expect(await rows("select state from okm_steps")).toEqual([{ state: "retry" }]);
    });
  },
  180_000,
);

postgresTest(
  gate,
  "a noinherit login maintains a partition",
  async () => {
    await withLogin({ inherit: false, program: booked() }, async ({ rows, run }) => {
      await run("generate", "init");
      await run("migrate", "apply");
      const children = () =>
        rows(
          "select inhrelid::regclass::text as name from pg_inherits where inhparent = 'bookings'::regclass order by 1",
        );
      const all = await children();
      await rows(`drop table ${String(all.at(-1)?.["name"])}`);
      expect(await run("partitions", "maintain", "bookings", "--dry-run")).toContain(
        "create table",
      );
      expect(await run("partitions", "maintain", "bookings")).toContain("create table");
      expect(await children()).toEqual(all);
    });
  },
  180_000,
);

postgresTest(
  gate,
  "a login that is not a member of the migration role is still refused, and baseline writes nothing",
  async () => {
    await withLogin({ inherit: false, program: booked() }, async (context) => {
      await withoutLedger(context);
      const { project, login, migration, rows } = context;
      await rows(`revoke ${quoteIdent(migration)} from ${quoteIdent(login)}`);
      const refused = await project.run("migrate", "baseline");
      expect(refused.status).not.toBe(0);
      expect(refused.out).toContain("permission denied");
      expect(await rows("select relname from pg_class where relname like 'okm\\_%'")).toEqual([]);
    });
  },
  180_000,
);
