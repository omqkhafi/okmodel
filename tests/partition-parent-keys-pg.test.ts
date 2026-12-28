/**
 * A key or a foreign key added to a table that is already partitioned.
 *
 * PostgreSQL builds no index concurrently on a partitioned table, takes over none there, and on
 * 15 to 17 adds no `not valid` foreign key there. The plan builds each partition first and lets
 * the parent adopt it. A partition keeps the name the plan gave its index or foreign key only
 * when the parent adopted it, so the names show the parent statement built nothing.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { type LoopProject, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Shape = {
  readonly namespace?: string;
  readonly key?: string;
  readonly unique?: string;
  readonly references?: string;
};

/** `jan`, a sub-partitioned `feb`, and a default. */
function source(shape: Shape): string {
  const references =
    shape.references === undefined ? "" : `.references("users"${shape.references})`;
  return `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const users = table("users", { id: t.integer().primaryKey() });

const events = table(
  "events",
  { id: t.integer(), occurredAt: t.timestamptz(), kind: t.text(), email: t.text(), userId: t.integer()${references} },
  {
    ${shape.namespace === undefined ? "" : `namespace: "${shape.namespace}",`}
    primaryKey: ${shape.key ?? BASE_KEY},
    ${shape.unique === undefined ? "" : `unique: { events_email_key: ${shape.unique} },`}
    partition: partition({ by: "range", key: "occurredAt", timeZone: "UTC" }),
    partitions: {
      jan: { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" },
      feb: {
        from: "2026-02-01T00:00:00Z",
        to: "2026-03-01T00:00:00Z",
        partition: partition({ by: "list", key: "kind" }),
        partitions: { a: { in: ["a"] }, other: { default: true } },
      },
      rest: { default: true },
    },
  },
);

export default schema({ tables: [users, events] });
`;
}

const BASE_KEY = `["id", "occurredAt", "kind"]`;
const UNIQUE = `["email", "occurredAt", "kind"]`;

const WIDER: Shape = {
  key: `["id", "occurredAt", "kind", "userId"]`,
  unique: `["email", "occurredAt", "kind", "id"]`,
  references: `, { onDelete: "cascade" }`,
};

const LEAVES = ["events_feb_a", "events_feb_other", "events_jan", "events_rest"];
/** `events_mar` is made by hand, and no declaration lists it. */
const UNDECLARED = "events_mar";

async function rows(url: string, text: string): Promise<string[]> {
  const sql = openPostgres(url);
  try {
    const found = (await sql.unsafe(text)) as unknown as Record<string, unknown>[];
    return found.map((row) => Object.values(row).map(String).join(" "));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function ok(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}\n${ran.out}`);
  return ran.out;
}

/** An undeclared partition, and rows in it and in every declared one. */
async function seed(url: string, namespace: string): Promise<void> {
  const at = `"${namespace}".events`;
  await seedRows(url, [
    `create table "${namespace}".${UNDECLARED} partition of ${at} for values from ('2026-03-01Z') to ('2026-04-01Z')`,
    `insert into public.users (id) values (1), (2)`,
    `insert into ${at} (id, "occurredAt", kind, email, "userId")
      select g, at, case when g % 2 = 0 then 'a' else 'b' end, 'u' || g, 1 + g % 2
      from (values ('2026-01-10Z'::timestamptz), ('2026-02-10Z'), ('2026-03-10Z'), ('2027-01-10Z')) v(at),
      lateral (select row_number() over () + extract(epoch from at)::int % 100000 as g from generate_series(1, 20)) n`,
  ]);
}

/**
 * Each index of a partition with the parent index it belongs to, and each foreign key of a
 * partition. A partition with two foreign keys lists two.
 */
async function parts(url: string, namespace: string) {
  const tree = `(select relid from pg_partition_tree('"${namespace}".events') where level > 0)`;
  const indexes = await rows(
    url,
    `select t.relname as t, i.relname as i, coalesce(p.relname, 'none') as p, x.indisvalid as v
     from pg_index x
     join pg_class i on i.oid = x.indexrelid
     join pg_class t on t.oid = x.indrelid
     left join pg_inherits h on h.inhrelid = i.oid
     left join pg_class p on p.oid = h.inhparent
     where x.indrelid in ${tree} order by 1, 2`,
  );
  const foreign = await rows(
    url,
    `select t.relname as t, c.conname as c, coalesce(p.conname, 'none') as p, c.convalidated as v, c.confdeltype as d
     from pg_constraint c
     join pg_class t on t.oid = c.conrelid
     left join pg_constraint p on p.oid = c.conparentid
     where c.contype = 'f' and c.conrelid in ${tree} order by 1, 2`,
  );
  return { indexes, foreign };
}

function of(found: readonly string[], table: string): string[] {
  return found
    .filter((row) => row.startsWith(`${table} `))
    .map((row) => row.slice(table.length + 1));
}

/**
 * Every partition has each key, adopted by the level above it, and one foreign key. `rebuilt` is
 * the keys, and `foreignKey` whether the foreign key, that this plan added, whose names on the
 * partitions are the plan's.
 */
async function expectAdopted(
  url: string,
  namespace: string,
  rebuilt: readonly ("events_email_key" | "events_pkey")[],
  action: string,
  { keys = 2, foreignKey = true } = {},
) {
  const { indexes, foreign } = await parts(url, namespace);
  for (const table of [...LEAVES, "events_feb", UNDECLARED]) {
    const found = of(indexes, table);
    expect(found).toHaveLength(keys);
    for (const row of found) expect(row).toMatch(/^\S+ (?!none )\S+ true$/);
    expect(of(foreign, table)).toHaveLength(1);
    expect(of(foreign, table)[0]).toEndWith(` true ${action}`);
  }
  for (const table of LEAVES) {
    const sub = table.startsWith("events_feb_");
    for (const key of rebuilt) {
      const above = sub ? `events_feb_${key}` : key;
      expect(of(indexes, table)).toContain(`${table}_${key} ${above} true`);
    }
    if (!foreignKey) continue;
    const above = sub ? "events_feb_events_userId_fkey" : "events_userId_fkey";
    expect(of(foreign, table)).toEqual([`${table}_events_userId_fkey ${above} true ${action}`]);
  }
}

/** `check` and `migrate verify` pass, and neither `generate` nor `push` has anything left. */
async function closed(project: LoopProject, through: "apply" | "push") {
  await ok(project, "check");
  if (through === "apply") {
    await ok(project, "migrate", "verify");
    expect(await ok(project, "generate")).toMatch(/no changes/i);
  }
  const dry = await ok(project, "push", "--dry-run");
  expect(dry).not.toMatch(/alter table|create .*index/i);
}

async function change(
  project: LoopProject,
  through: "apply" | "push",
  next: string,
  acks: readonly string[],
) {
  project.write(next);
  if (through === "push") {
    await ok(project, "push", "--allow-data-loss");
    return;
  }
  await ok(project, "generate", ...acks.flatMap((ack) => ["--ack", ack]));
  await ok(project, "migrate", "apply");
}

/** A new key that holds the old one needs no OKM1528. */
const UNIQUE_ACK = "OKM1528=the rows are unique";
const FOREIGN_ACK = "OKM1532=every user exists";

async function withBase(
  shape: Shape,
  through: "apply" | "push",
  fn: (project: LoopProject, url: string) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await withLoopProject(database.url, source(shape), async (project) => {
      if (through === "apply") {
        await ok(project, "generate", "init");
        await ok(project, "migrate", "apply");
      } else await ok(project, "push");
      await seed(database.url, shape.namespace ?? "public");
      await fn(project, database.url);
    });
  } finally {
    await database.close();
  }
}

for (const through of ["apply", "push"] as const) {
  for (const namespace of [undefined, "app2"]) {
    const where = namespace === undefined ? "public" : "a namespace";
    postgresTest(
      gate,
      `through ${through} in ${where}, a new unique and foreign key, then a changed primary key, unique, and foreign key, are adopted from the partitions`,
      async () => {
        const base: Shape = namespace === undefined ? {} : { namespace };
        const at = namespace ?? "public";
        await withBase(base, through, async (project, url) => {
          const digest = `select md5(string_agg(e::text, '|' order by id, "occurredAt")) from "${at}".events e`;
          const before = await rows(url, digest);
          await change(project, through, source({ ...base, unique: UNIQUE, references: "" }), [
            UNIQUE_ACK,
            FOREIGN_ACK,
          ]);
          await expectAdopted(url, at, ["events_email_key"], "a");
          await closed(project, through);
          await change(project, through, source({ ...base, ...WIDER }), [FOREIGN_ACK]);
          await expectAdopted(url, at, ["events_email_key", "events_pkey"], "c");
          await closed(project, through);
          expect(await rows(url, digest)).toEqual(before);
        });
      },
      360_000,
    );
  }
}

postgresTest(
  gate,
  "an apply that stops after the builds and before the swap keeps the old key, and the next one finishes",
  async () => {
    const shape: Shape = { unique: UNIQUE, references: "" };
    await withBase(shape, "apply", async (project, url) => {
      project.write(source({ ...shape, key: WIDER.key ?? BASE_KEY }));
      await ok(project, "generate");
      const holder = openPostgres(url);
      const reserved = await holder.reserve();
      try {
        // Only the parent: the builds on the partitions go on, and the swap cannot.
        await reserved.unsafe("begin");
        await reserved.unsafe("lock table only events in access share mode");
        const stopped = await project.run("migrate", "apply", "--lock-wait", "2s");
        expect(stopped.status).not.toBe(0);
        await reserved.unsafe("rollback");
      } finally {
        reserved.release();
        await holder.end({ timeout: 5 });
      }
      const halfway = await parts(url, "public");
      expect(of(halfway.indexes, "events_jan").map((row) => row.split(" ")[0])).toContain(
        "events_jan_events_pkey_okmnew",
      );
      expect(
        await rows(
          url,
          `select pg_get_constraintdef(oid) as d from pg_constraint
          where conrelid = 'events'::regclass and contype = 'p'`,
        ),
      ).toEqual([`PRIMARY KEY (id, "occurredAt", kind)`]);
      await ok(project, "migrate", "apply");
      await expectAdopted(url, "public", ["events_pkey"], "a", { foreignKey: false });
      await closed(project, "apply");
    });
  },
  360_000,
);

postgresTest(
  gate,
  "a foreign key that only the first partition holds, as 0.12.3 left it, moves to the parent",
  async () => {
    const shape: Shape = { references: "" };
    await withBase(shape, "apply", async (project, url) => {
      await seedRows(url, [
        `alter table events drop constraint "events_userId_fkey"`,
        `alter table events_jan add constraint "events_jan_events_userId_fkey" foreign key ("userId") references users (id)`,
      ]);
      const found = await project.run("check");
      expect(found.status).not.toBe(0);
      expect(found.out).toContain("drop constraint if exists");
      await ok(project, "push");
      await expectAdopted(url, "public", [], "a", { keys: 1 });
      await closed(project, "apply");
    });
  },
  360_000,
);

postgresTest(
  gate,
  "a push that stops on a row in the second partition finishes on the next run",
  async () => {
    await withBase({}, "push", async (project, url) => {
      await seedRows(url, [
        `insert into events (id, "occurredAt", kind, email, "userId") values (999, '2026-02-10Z', 'a', 'bad', 99)`,
      ]);
      project.write(source({ references: "" }));
      // The one drop is the first partition's, for the shape 0.12.3 left.
      const plan = await ok(project, "push", "--dry-run");
      expect(plan.match(/drop constraint/g)).toHaveLength(1);
      expect(plan).toContain(`"events_jan" drop constraint if exists`);
      const stopped = await project.run("push");
      expect(stopped.status).not.toBe(0);
      expect(stopped.out).toContain("events_feb_a_events_userId_fkey");
      // The first partition is validated, the others are not, and the parent has none.
      const halfway = (await parts(url, "public")).foreign;
      expect(of(halfway, "events_jan")).toEqual(["events_jan_events_userId_fkey none true a"]);
      expect(of(halfway, "events_feb_a")).toEqual(["events_feb_a_events_userId_fkey none false a"]);
      await seedRows(url, [`delete from events where id = 999`]);
      await ok(project, "push");
      await expectAdopted(url, "public", [], "a", { keys: 1 });
      await closed(project, "push");
    });
  },
  360_000,
);

postgresTest(
  gate,
  "a new unique and foreign key apply after retain detached a partition",
  async () => {
    const month = (offset: number) => {
      const now = new Date();
      return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1))
        .toISOString()
        .slice(0, 10);
    };
    const logs = (keys: boolean) => `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const users = table("users", { id: t.integer().primaryKey() });

const logs = table(
  "logs",
  { id: t.integer(), at: t.timestamptz(), userId: t.integer()${keys ? `.references("users")` : ""} },
  {
    primaryKey: ["id", "at"],
    ${keys ? `unique: { logs_user_key: ["userId", "at", "id"] },` : ""}
    partition: partition({ by: "range", key: "at", width: "month", timeZone: "UTC", origin: "${month(-6)}", ahead: 1, retain: { for: "3 months", then: "detach" } }),
  },
);

export default schema({ tables: [users, logs] });
`;
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, logs(false), async (project) => {
        await ok(project, "generate", "init");
        await ok(project, "migrate", "apply");
        await seedRows(database.url, [
          `insert into users (id) values (1)`,
          `insert into logs (id, at, "userId") values (1, '${month(-6)}T12:00:00Z', 1), (2, now(), 1)`,
        ]);
        expect(await ok(project, "partitions", "maintain", "logs")).toContain("detach partition");
        await change(project, "apply", logs(true), [FOREIGN_ACK]);
        await closed(project, "apply");
      });
    } finally {
      await database.close();
    }
  },
  360_000,
);

postgresTest(
  gate,
  "a table whose partitions another tool owns takes the plain statement on the parent, marked blocking",
  async () => {
    const external = (keys: boolean) => `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const users = table("users", { id: t.integer().primaryKey() });

const events = table(
  "events",
  { id: t.integer(), occurredAt: t.timestamptz(), userId: t.integer()${keys ? `.references("users")` : ""} },
  {
    primaryKey: ${keys ? `["occurredAt", "id"]` : `["id", "occurredAt"]`},
    ${keys ? `unique: { events_user_key: ["userId", "occurredAt", "id"] },` : ""}
    partition: partition({ by: "range", key: "occurredAt", timeZone: "UTC", children: "external" }),
  },
);

export default schema({ tables: [users, events] });
`;
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, external(false), async (project) => {
        await ok(project, "generate", "init");
        await ok(project, "migrate", "apply");
        await seedRows(database.url, [
          `create table events_all partition of events default`,
          `insert into users (id) values (1)`,
          `insert into events (id, "occurredAt", "userId") values (1, now(), 1)`,
        ]);
        project.write(external(true));
        await ok(project, "generate", "--ack", FOREIGN_ACK, "--ack", "OKM1536=small");
        expect(await ok(project, "migrate", "plan")).toContain("-- weight: blocking");
        await ok(project, "migrate", "apply");
        await closed(project, "apply");
      });
    } finally {
      await database.close();
    }
  },
  360_000,
);

postgresTest(
  gate,
  "a swapped key that another table reads, and a new foreign key to the table itself",
  async () => {
    const linked = (wider: boolean, self: boolean) => {
      const key = wider ? `["id", "occurredAt", "tenant"]` : `["id", "occurredAt"]`;
      const to = (prefix: string) =>
        wider
          ? `columns: ["${prefix}Id", "${prefix}At", "tenant"], references: { table: "events", columns: ["id", "occurredAt", "tenant"] }`
          : `columns: ["${prefix}Id", "${prefix}At"], references: { table: "events", columns: ["id", "occurredAt"] }`;
      return `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const events = table(
  "events",
  { id: t.integer(), occurredAt: t.timestamptz(), tenant: t.integer(), parentId: t.integer().nullable(), parentAt: t.timestamptz().nullable() },
  {
    primaryKey: ${key},
    ${self ? `foreignKeys: () => ({ parent: { ${to("parent")} } }),` : ""}
    partition: partition({ by: "range", key: "occurredAt", width: "month", timeZone: "UTC", origin: "2026-01-01", ahead: 1 }),
  },
);

const notes = table(
  "notes",
  { id: t.integer().primaryKey(), eventId: t.integer(), eventAt: t.timestamptz(), tenant: t.integer() },
  { foreignKeys: () => ({ event: { ${to("event")} } }) },
);

export default schema({ tables: [events, notes] });
`;
    };
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, linked(false, false), async (project) => {
        await ok(project, "generate", "init");
        await ok(project, "migrate", "apply");
        await seedRows(database.url, [
          `insert into events (id, "occurredAt", tenant) values (1, '2026-01-02Z', 7)`,
          `insert into events (id, "occurredAt", tenant, "parentId", "parentAt") values (2, '2026-02-02Z', 7, 1, '2026-01-02Z')`,
          `insert into notes (id, "eventId", "eventAt", tenant) values (1, 1, '2026-01-02Z', 7)`,
        ]);
        await change(project, "apply", linked(false, true), [FOREIGN_ACK]);
        await closed(project, "apply");
        await change(project, "apply", linked(true, true), [FOREIGN_ACK]);
        await closed(project, "apply");
      });
      // Each partition has one foreign key to the table itself, adopted by the parent's.
      expect(
        await rows(
          database.url,
          `select bool_and(c.conname = c.conrelid::regclass::text || '_parent' and p.conname = 'parent') as adopted,
             count(*) = (select count(*) from pg_inherits where inhparent = 'events'::regclass) as each
           from pg_constraint c join pg_inherits i on i.inhrelid = c.conrelid and i.inhparent = 'events'::regclass
           left join pg_constraint p on p.oid = c.conparentid
           where c.contype = 'f'`,
        ),
      ).toEqual(["true true"]);
    } finally {
      await database.close();
    }
  },
  360_000,
);
