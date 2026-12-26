/**
 * A plain table whose schema now declares a partition.
 *
 * `okm migrate apply` with nothing pending and no `okm generate` must not run
 * the window pass on a table that is not partitioned in the database. The
 * conversion comes from `generate` and `apply`.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const PLAIN = `import { schema, table, t } from "okmodel/pg";

const events = table(
  "events",
  { id: t.integer(), occurredAt: t.timestamptz(), body: t.text() },
  { primaryKey: ["id", "occurredAt"] },
);

export default schema({ tables: [events] });
`;

const PARTITIONED = `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const events = table(
  "events",
  { id: t.integer(), occurredAt: t.timestamptz(), body: t.text() },
  {
    primaryKey: ["id", "occurredAt"],
    partition: partition({ by: "range", key: "occurredAt", width: "month", timeZone: "UTC", origin: "2026-01-01", ahead: 1 }),
  },
);

export default schema({ tables: [events] });
`;

const SEED = [
  `insert into events (id, "occurredAt", body) select g, '2026-01-10T00:00:00Z'::timestamptz + (g || ' minutes')::interval, 'row ' || g from generate_series(1, 50) g`,
];

async function scalar(url: string, text: string): Promise<string> {
  const sql = openPostgres(url);
  try {
    const rows = (await sql.unsafe(text)) as unknown as Record<string, string | null>[];
    return Object.values(rows[0] ?? {})[0] ?? "";
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const DIGEST = `select md5(string_agg(e::text, '|' order by id)) from events e`;
const TABLES = `select count(*) from pg_class where relname like 'events%' and relkind in ('r','p')`;

postgresTest(
  gate,
  "okm migrate apply with nothing pending on a plain table whose schema declares a partition creates nothing and says to run okm generate",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, PLAIN, async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("migrate", "apply")).status).toBe(0);
        await seedRows(database.url, SEED);
        const before = await scalar(database.url, DIGEST);
        project.write(PARTITIONED);
        const ran = await project.run("migrate", "apply");
        expect(ran.status).not.toBe(0);
        expect(ran.out).toMatch(/OKM\d{4}/);
        expect(ran.out).toContain("okm generate");
        expect(ran.out).not.toContain("ATTACH PARTITION cannot be performed");
        expect(await scalar(database.url, TABLES)).toBe("1");
        expect(await scalar(database.url, DIGEST)).toBe(before);
      });
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "okm partitions maintain on a plain table whose schema declares a partition creates nothing and says to run okm generate",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, PLAIN, async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("migrate", "apply")).status).toBe(0);
        project.write(PARTITIONED);
        const ran = await project.run("partitions", "maintain", "events");
        expect(ran.status).not.toBe(0);
        expect(ran.out).toContain("okm generate");
        expect(await scalar(database.url, TABLES)).toBe("1");
      });
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "generate and apply convert the plain table with rows to a partitioned table with the same rows and the loop closes",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(PLAIN, database.url, {
        evolve: { next: PARTITIONED, seed: SEED },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      expect(
        await scalar(database.url, `select relkind::text from pg_class where relname = 'events'`),
      ).toBe("p");
      expect(await scalar(database.url, `select count(*) from events`)).toBe("50");
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "after the refused apply, generate and apply convert the rows with an identical md5",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, PLAIN, async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("migrate", "apply")).status).toBe(0);
        await seedRows(database.url, SEED);
        const before = await scalar(database.url, DIGEST);
        project.write(PARTITIONED);
        expect((await project.run("migrate", "apply")).status).not.toBe(0);
        const generated = await project.run("generate");
        expect(generated.status).toBe(0);
        const applied = await project.run("migrate", "apply");
        expect(applied.status).toBe(0);
        expect(await scalar(database.url, DIGEST)).toBe(before);
        expect(
          await scalar(database.url, `select relkind::text from pg_class where relname = 'events'`),
        ).toBe("p");
        expect((await project.run("check")).status).toBe(0);
      });
    } finally {
      await database.close();
    }
  },
  240_000,
);

const month = `partition({ by: "range", key: "occurredAt", width: "month", timeZone: "UTC", origin: "2026-01-01", ahead: 1 })`;

/** `events.userId` references `users`, then `events` gets `partition`. */
function referencing(partitioned: boolean): string {
  return `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const users = table("users", { id: t.integer().primaryKey() });

const events = table(
  "events",
  { id: t.integer(), occurredAt: t.timestamptz(), userId: t.integer().references("users") },
  { primaryKey: ["id", "occurredAt"]${partitioned ? `, partition: ${month}` : ""} },
);

export default schema({ tables: [users, events] });
`;
}

/**
 * A composite key with actions, a deferrable key, a key to the table itself, a check, and an
 * exclusion constraint.
 */
function constrained(partitioned: boolean): string {
  return `import { Deferrable, schema, sql, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const users = table(
  "users",
  { id: t.integer().primaryKey(), region: t.integer() },
  { unique: { pair: ["id", "region"] } },
);

const events = table(
  "events",
  {
    id: t.integer(),
    occurredAt: t.timestamptz(),
    userId: t.integer(),
    region: t.integer(),
    owner: t.integer().references("users", { onDelete: "cascade", onUpdate: "cascade" }),
    parentId: t.integer().nullable(),
    parentAt: t.timestamptz().nullable(),
  },
  {
    primaryKey: ["id", "occurredAt"],
    foreignKeys: () => ({
      home: {
        columns: ["userId", "region"],
        references: { table: "users", columns: ["id", "region"] },
        deferrable: Deferrable.initiallyDeferred,
        comment: "the home of the user",
      },
      parent: {
        columns: ["parentId", "parentAt"],
        references: { table: "events", columns: ["id", "occurredAt"] },
      },
    }),
    checks: { positive: (columns) => sql\`\${columns.id} > 0\` },
    exclusions: (columns) => ({
      one: { on: [[columns.occurredAt, "eq"], [columns.id, "eq"]] },
    }),
    ${partitioned ? `partition: ${month},` : ""}
  },
);

export default schema({ tables: [users, events] });
`;
}

const JANUARY = "2026-01-10T00:00:00Z";

/** Runs one statement and returns the server's refusal, or `""` when it was accepted. */
async function refusal(url: string, text: string): Promise<string> {
  try {
    await scalar(url, text);
    return "";
  } catch (error) {
    return String(error);
  }
}

/** The month after now is a partition `ahead: 1` creates, and is never the first one. */
function laterInstant(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 2)).toISOString();
}

/** Converts `plain` through the CLI, then proves the loop is closed and the rows are unchanged. */
async function convert(
  url: string,
  plain: string,
  partitioned: string,
  seed: readonly string[],
  then: () => Promise<void>,
): Promise<void> {
  await withLoopProject(url, plain, async (project) => {
    const ok = async (...argv: string[]): Promise<string> => {
      const ran = await project.run(...argv);
      if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}\n${ran.out}`);
      return ran.out;
    };
    await ok("generate", "init");
    await ok("migrate", "apply");
    await seedRows(url, seed);
    const before = await scalar(url, DIGEST);
    project.write(partitioned);
    await ok("generate");
    await ok("migrate", "apply");
    expect(await scalar(url, DIGEST)).toBe(before);
    await ok("check");
    await ok("migrate", "verify");
    expect(await ok("generate")).toContain("no changes");
    await then();
  });
}

postgresTest(
  gate,
  "a converted table has its foreign key on the parent, so every partition refuses a missing parent row",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await convert(
        database.url,
        referencing(false),
        referencing(true),
        [
          `insert into users values (1)`,
          `insert into events values (1, '${JANUARY}', 1), (2, '${JANUARY}', 1)`,
        ],
        async () => {
          for (const at of [JANUARY, laterInstant()]) {
            expect(
              await refusal(database.url, `insert into events values (9, '${at}', 404)`),
            ).toContain("events_userId_fkey");
          }
          // The attach adopted the first partition's key, so it has one and not a second copy.
          expect(
            await scalar(
              database.url,
              `select count(*) from pg_constraint c join pg_inherits i on i.inhrelid = c.conrelid where i.inhparent = 'events'::regclass and c.contype = 'f' and c.conname like '%userId%' and c.conrelid::regclass::text like '%2026_01%'`,
            ),
          ).toBe("1");
        },
      );
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a conversion keeps composite, self-referencing, deferrable and acting foreign keys, checks and exclusions",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const major = Number(
        await scalar(database.url, `select current_setting('server_version_num')`),
      );
      const seed = [
        `insert into users values (1, 7)`,
        `insert into events (id, "occurredAt", "userId", region, owner, "parentId", "parentAt") values (1, '${JANUARY}', 1, 7, 1, null, null)`,
        `insert into events (id, "occurredAt", "userId", region, owner, "parentId", "parentAt") values (2, '${JANUARY}', 1, 7, 1, 1, '${JANUARY}')`,
      ];
      if (major < 170_000) {
        await withLoopProject(database.url, constrained(false), async (project) => {
          expect((await project.run("generate", "init")).status).toBe(0);
          const ran = await project.run("migrate", "apply");
          if (ran.status !== 0) throw new Error(ran.out);
          await seedRows(database.url, seed);
          project.write(constrained(true));
          expect((await project.run("generate")).status).toBe(0);
          const refused = await project.run("migrate", "apply");
          expect(refused.status).not.toBe(0);
          expect(refused.out).toContain("OKM1932");
          expect(refused.out).toContain("events_one_excl");
          expect(await scalar(database.url, TABLES)).toBe("1");
        });
        return;
      }
      await convert(database.url, constrained(false), constrained(true), seed, async () => {
        const at = laterInstant();
        const row = (values: string) =>
          `insert into events (id, "occurredAt", "userId", region, owner, "parentId", "parentAt") values (${values})`;
        for (const when of [JANUARY, at]) {
          const refused = async (values: string) => refusal(database.url, row(values));
          expect(await refused(`9, '${when}', 1, 8, 1, null, null`)).toContain("home");
          expect(await refused(`9, '${when}', 1, 7, 404, null, null`)).toContain("owner_fkey");
          expect(await refused(`9, '${when}', 1, 7, 1, 404, '${when}'`)).toContain("parent");
          expect(await refused(`0, '${when}', 1, 7, 1, null, null`)).toContain(
            "events_positive_check",
          );
        }
        expect(
          await scalar(
            database.url,
            `select string_agg(conname || ' ' || pg_get_constraintdef(oid), '; ' order by conname) from pg_constraint where conrelid = 'events'::regclass and conparentid = 0 and contype in ('c', 'f', 'x')`,
          ),
        ).toBe(
          [
            'events_one_excl EXCLUDE USING gist ("occurredAt" WITH =, id WITH =)',
            "events_owner_fkey FOREIGN KEY (owner) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE",
            "events_positive_check CHECK ((id > 0))",
            'home FOREIGN KEY ("userId", region) REFERENCES users(id, region) DEFERRABLE INITIALLY DEFERRED',
            'parent FOREIGN KEY ("parentId", "parentAt") REFERENCES events(id, "occurredAt")',
          ].join("; "),
        );
        expect(
          await scalar(
            database.url,
            `select obj_description(oid, 'pg_constraint') from pg_constraint where conrelid = 'events'::regclass and conname = 'home'`,
          ),
        ).toBe("the home of the user");
        // A row of a later partition points at one of the first partition, and the actions reach it.
        await scalar(database.url, `insert into users values (3, 9)`);
        await scalar(database.url, row(`3, '${at}', 1, 7, 3, 1, '${JANUARY}'`));
        await scalar(database.url, `update users set id = 4 where id = 3`);
        expect(await scalar(database.url, `select owner::text from events where id = 3`)).toBe("4");
        await scalar(database.url, `delete from users where id = 4`);
        expect(await scalar(database.url, `select count(*) from events`)).toBe("2");
      });
    } finally {
      await database.close();
    }
  },
  240_000,
);

/** The second schema changes, adds, and drops constraints in the migration that partitions. */
function changing(partitioned: boolean): string {
  return `import { schema, sql, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const users = table("users", { id: t.integer().primaryKey() });
const kinds = table("kinds", { id: t.integer().primaryKey() });

const events = table(
  "events",
  {
    id: t.integer(),
    occurredAt: t.timestamptz(),
    owner: t.integer().references("users"${partitioned ? `, { onDelete: "cascade" }` : ""}),
    editor: t.integer()${partitioned ? `.references("users")` : ""},
    kind: t.integer().nullable()${partitioned ? `.references("kinds")` : ""},
    former: t.integer()${partitioned ? "" : `.references("users")`},
  },
  {
    primaryKey: ["id", "occurredAt"],
    checks: { positive: (columns) => sql\`\${columns.id} > ${partitioned ? 0 : -1}\` },
    ${partitioned ? `partition: ${month},` : ""}
  },
);

export default schema({ tables: [users, kinds, events] });
`;
}

postgresTest(
  gate,
  "a foreign key or check that is new or changed in the converting migration is on every partition",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, changing(false), async (project) => {
        const ok = async (...argv: string[]): Promise<string> => {
          const ran = await project.run(...argv);
          if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}\n${ran.out}`);
          return ran.out;
        };
        await ok("generate", "init");
        await ok("migrate", "apply");
        const columns = `events (id, "occurredAt", owner, editor, kind, former)`;
        await seedRows(database.url, [
          `insert into users values (1)`,
          `insert into ${columns} values (1, '${JANUARY}', 1, 1, null, 1)`,
        ]);
        const before = await scalar(database.url, DIGEST);
        project.write(changing(true));
        await ok("generate", "--ack", "OKM1531=every id is positive");
        await ok("migrate", "apply");
        expect(await scalar(database.url, DIGEST)).toBe(before);
        await ok("check");
        await ok("migrate", "verify");
        expect(await ok("generate")).toContain("no changes");
        for (const at of [JANUARY, laterInstant()]) {
          const refused = (values: string) =>
            refusal(database.url, `insert into ${columns} values (${values})`);
          expect(await refused(`9, '${at}', 404, 1, null, 1`)).toContain("owner");
          expect(await refused(`9, '${at}', 1, 404, null, 1`)).toContain("editor");
          expect(await refused(`9, '${at}', 1, 1, 404, 1`)).toContain("kind");
          expect(await refused(`0, '${at}', 1, 1, null, 1`)).toContain("positive");
          // `former` lost its key.
          expect(await refused(`9, '${at}', 1, 1, null, 404`)).toBe("");
          await scalar(database.url, `delete from events where id = 9`);
        }
      });
    } finally {
      await database.close();
    }
  },
  240_000,
);

/** The second schema changes both keys and adds a third in the migration that partitions. */
function rekeyed(partitioned: boolean): string {
  const extra = partitioned ? `, "occurredAt"` : "";
  return `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const users = table("users", { id: t.integer().primaryKey() });

const events = table(
  "events",
  {
    id: t.integer(),
    occurredAt: t.timestamptz(),
    userId: t.integer().references("users"),
    email: t.text(),
    body: t.text(),
  },
  {
    primaryKey: ["id"${extra}],
    unique: {
      events_email_key: ["email"${extra}],
      ${partitioned ? `events_body_key: ["body", "occurredAt"],` : ""}
    },
    ${partitioned ? `partition: ${month},` : ""}
  },
);

export default schema({ tables: [users, events] });
`;
}

postgresTest(
  gate,
  "a conversion that changes and adds keys creates each key and the foreign key once",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, rekeyed(false), async (project) => {
        const ok = async (...argv: string[]): Promise<string> => {
          const ran = await project.run(...argv);
          if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}\n${ran.out}`);
          return ran.out;
        };
        await ok("generate", "init");
        await ok("migrate", "apply");
        await seedRows(database.url, [
          `insert into users values (1)`,
          `insert into events (id, "occurredAt", "userId", email, body) values (1, '${JANUARY}', 1, 'a@x', 'one')`,
        ]);
        const before = await scalar(database.url, DIGEST);
        project.write(rekeyed(true));
        await ok("generate", "--ack", "OKM1528=each body is written once");
        await ok("migrate", "apply");
        expect(await scalar(database.url, DIGEST)).toBe(before);
        await ok("check");
        await ok("migrate", "verify");
        expect(await ok("generate")).toContain("no changes");
        expect(
          await scalar(
            database.url,
            `select string_agg(conname, ',' order by conname) from pg_constraint where conrelid = 'events'::regclass and conparentid = 0 and contype in ('p', 'u', 'f')`,
          ),
        ).toBe("events_body_key,events_email_key,events_pkey,events_userId_fkey");
      });
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a conversion whose new foreign key needs a table the same migration creates is refused by generate",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, referencing(false), async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        project.write(
          referencing(true)
            .replace(
              "const events",
              'const kinds = table("kinds", { id: t.integer().primaryKey() });\n\nconst events',
            )
            .replace(
              'userId: t.integer().references("users")',
              'userId: t.integer().references("kinds")',
            )
            .replace("[users, events]", "[users, kinds, events]"),
        );
        const ran = await project.run("generate");
        expect(ran.status).not.toBe(0);
        expect(ran.out).toContain("OKM1932");
        expect(ran.out).toContain("events_userId_fkey");
      });
    } finally {
      await database.close();
    }
  },
  240_000,
);
