/**
 * A conversion that changes the primary key or a `unique`.
 *
 * PostgreSQL wants the partition column in each key, so the usual `["id"]` table
 * gains it in the same change that partitions it. The new index is built
 * concurrently, takes the old key's place, and the attach adopts it.
 */

import { expect } from "bun:test";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { cleanEnv } from "./cli-output-harness.js";
import { type LoopProject, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const cli = join(import.meta.dir, "..", "src/tooling/cli.ts");

type Shape = {
  readonly id?: "t.integer()" | "t.identity()";
  readonly key?: string;
  readonly unique?: string;
  readonly partition?: string;
};

const MONTHLY = `partition: partition({ by: "range", key: "occurredAt", width: "month", timeZone: "UTC", origin: "2026-01-01", ahead: 1 }),`;

function source(shape: Shape): string {
  return `import { schema, table, t } from "okmodel/pg";
import { MINVALUE, partition } from "okmodel/pg/partition";

const events = table(
  "events",
  { id: ${shape.id ?? "t.integer()"}, occurredAt: t.timestamptz(), email: t.text() },
  {
    primaryKey: ${shape.key ?? `["id"]`},
    ${shape.unique === undefined ? "" : `unique: { events_email_key: ${shape.unique} },`}
    ${shape.partition ?? ""}
  },
);

export default schema({ tables: [events] });
`;
}

const BOTH = `["id", "occurredAt"]`;

/** `count` rows, one every `step` from the start of 2026. */
function rows(count: number, step: string, identity = false): string {
  return `insert into events (${identity ? "" : "id, "}"occurredAt", email)
    select ${identity ? "" : "g, "}'2026-01-02T00:00:00Z'::timestamptz + (g - 1) * interval '${step}', 'u' || g
    from generate_series(1, ${String(count)}) g`;
}

const DIGEST = `select md5(string_agg(e::text, '|' order by id)) from events e`;
const RELKIND = `select relkind::text from pg_class where relname = 'events'`;

/** Each index of the first child, with the parent index it belongs to. */
const CHILD_INDEXES = `select string_agg(c.relname || '>' || coalesce(p.relname, 'none'), ',' order by c.relname)
  from pg_index i
  join pg_class c on c.oid = i.indexrelid
  left join pg_inherits h on h.inhrelid = c.oid
  left join pg_class p on p.oid = h.inhparent
  where i.indrelid = 'events_2026_01'::regclass`;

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

/** `generate` with no acknowledgement, `apply`, `check`, `verify`, and the same rows. */
async function convert(project: LoopProject, url: string, next: Shape): Promise<void> {
  const before = await scalar(url, DIGEST);
  project.write(source(next));
  await ok(project, "generate");
  await ok(project, "migrate", "apply");
  await ok(project, "check");
  await ok(project, "migrate", "verify");
  expect(await scalar(url, RELKIND)).toBe("p");
  expect(await scalar(url, DIGEST)).toBe(before);
}

for (const id of ["t.integer()", "t.identity()"] as const) {
  postgresTest(
    gate,
    `a ${id} table keyed by id converts to monthly partitions and the attach builds no index`,
    async () => {
      const identity = id === "t.identity()";
      await withSeeded({ id }, rows(50, "1 minute", identity), async (project, url) => {
        await convert(project, url, { id, key: BOTH, partition: MONTHLY });
        expect(await scalar(url, CHILD_INDEXES)).toBe("events_2026_01_events_pkey>events_pkey");
      });
    },
    240_000,
  );
}

postgresTest(
  gate,
  "a unique that gains the partition column is swapped with the key",
  async () => {
    await withSeeded({ unique: `["email"]` }, rows(50, "1 minute"), async (project, url) => {
      await convert(project, url, {
        key: BOTH,
        unique: `["email", "occurredAt"]`,
        partition: MONTHLY,
      });
      expect(await scalar(url, CHILD_INDEXES)).toBe(
        "events_2026_01_events_email_key>events_email_key,events_2026_01_events_pkey>events_pkey",
      );
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a unique the declaration keeps is on the new parent too",
  async () => {
    const keys = { key: BOTH, unique: `["email", "occurredAt"]` };
    await withSeeded(keys, rows(50, "1 minute"), async (project, url) => {
      await convert(project, url, { ...keys, partition: MONTHLY });
      expect(await scalar(url, CHILD_INDEXES)).toBe(
        "events_2026_01_events_email_key>events_email_key,events_2026_01_events_pkey>events_pkey",
      );
    });
  },
  240_000,
);

postgresTest(
  gate,
  "ten months of rows go to a history partition first, then to the monthly rule",
  async () => {
    const history = `partition: partition({ by: "range", key: "occurredAt", timeZone: "UTC" }),
    partitions: { history: { from: MINVALUE, to: "2026-11-01T00:00:00Z" } },`;
    const rule = `partition: partition({ by: "range", key: "occurredAt", width: "month", timeZone: "UTC", origin: "2026-11-01", ahead: 1 }),`;
    await withSeeded({}, rows(300, "1 day"), async (project, url) => {
      await convert(project, url, { key: BOTH, partition: history });
      await convert(project, url, { key: BOTH, partition: rule });
      await ok(project, "partitions", "maintain", "events");
      await ok(project, "check");
      expect(await scalar(url, `select count(*) from events_history`)).toBe("300");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "rows in several months with the rule alone ask for a history partition and change nothing",
  async () => {
    await withSeeded({}, rows(90, "1 day"), async (project, url) => {
      project.write(source({ key: BOTH, partition: MONTHLY }));
      const ran = await project.run("generate");
      expect(ran.status).not.toBe(0);
      expect(ran.out).toContain("OKM1560");
      expect(ran.out).toContain('history: { from: MINVALUE, to: "<next month>" }');
      expect(ran.out).not.toContain("Repair or delete");
      expect(await scalar(url, RELKIND)).toBe("r");
      expect(
        await scalar(url, `select count(*) from pg_index where indrelid = 'events'::regclass`),
      ).toBe("1");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "an apply stopped during the concurrent index build finishes when it runs again",
  async () => {
    await withSeeded({}, rows(50, "1 minute"), async (project, url) => {
      project.write(source({ key: BOTH, partition: MONTHLY }));
      await ok(project, "generate");
      const holder = openPostgres(url);
      const reserved = await holder.reserve();
      try {
        // A writer that has not committed: the concurrent build waits for it.
        await reserved.unsafe("begin");
        await reserved.unsafe("update events set email = email where id = 1");
        const child = Bun.spawn(["bun", cli, "migrate", "apply"], {
          cwd: project.dir,
          env: cleanEnv({ DATABASE_URL: url }),
          stdout: "ignore",
          stderr: "ignore",
        });
        const building = `select count(*) from pg_index i join pg_class c on c.oid = i.indexrelid
          where c.relname = 'events_2026_01_events_pkey' and not i.indisvalid`;
        const deadline = Date.now() + 30_000;
        while ((await scalar(url, building)) !== "1") {
          if (Date.now() > deadline) throw new Error("the index build did not start");
          await Bun.sleep(50);
        }
        child.kill("SIGKILL");
        await child.exited;
        await scalar(
          url,
          `select count(pg_terminate_backend(pid)) from pg_stat_activity
           where datname = current_database() and pid <> pg_backend_pid()
             and query ilike 'create unique index concurrently%'`,
        );
      } finally {
        await reserved.unsafe("rollback");
        reserved.release();
        await holder.end({ timeout: 5 });
      }
      await ok(project, "migrate", "apply");
      await ok(project, "check");
      expect(await scalar(url, RELKIND)).toBe("p");
      expect(await scalar(url, CHILD_INDEXES)).toBe("events_2026_01_events_pkey>events_pkey");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a new unique that holds no old key is still OKM1528",
  async () => {
    await withSeeded({}, rows(5, "1 minute"), async (project) => {
      project.write(source({ key: BOTH, unique: `["email", "occurredAt"]`, partition: MONTHLY }));
      const ran = await project.run("generate");
      expect(ran.status).not.toBe(0);
      expect(ran.out).toContain("OKM1528");
    });
  },
  240_000,
);
