/**
 * Key changes on a table after `retain` removed a partition, through the CLI.
 *
 * A migration file names every declared partition, and the database it runs on may have detached
 * or dropped one of them. `okm partitions maintain` records each, so `check` does not miss it and
 * apply skips the steps on it. A partition that is gone with no record is still a difference, and
 * `--record-dropped` is how a person says that `retain` dropped it. Dates are relative to today.
 */

import { cpSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { type LoopProject, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Then = "detach" | "drop";
type Keys = {
  readonly unique?: string;
  readonly references?: string;
};

/** First day of the month `offset` months from now, as `YYYY-MM-01`. */
function month(offset: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1))
    .toISOString()
    .slice(0, 10);
}

function child(offset: number): string {
  return `ev_${month(offset).slice(0, 7).replace("-", "_")}`;
}

/** Past `retain`: each ended at least three months ago on any day of this month. */
const OLD = [child(-5), child(-4)];
const NEWEST = child(1);

function source(then: Then, keys: Keys = {}, namespace?: string): string {
  const references = keys.references === undefined ? "" : `.references("users"${keys.references})`;
  return `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const users = table("users", { id: t.integer().primaryKey() });

const ev = table(
  "ev",
  { id: t.integer(), at: t.timestamptz(), code: t.text(), userId: t.integer()${references} },
  {
    ${namespace === undefined ? "" : `namespace: "${namespace}",`}
    primaryKey: ["id", "at"],
    ${keys.unique === undefined ? "" : `unique: { ev_code: ${keys.unique} },`}
    partition: partition({ by: "range", key: "at", width: "month", timeZone: "UTC", origin: "${month(-5)}", ahead: 1, retain: { for: "3 months", then: "${then}" } }),
  },
);

export default schema({ tables: [users, ev] });
`;
}

const ADDED: Keys = { unique: `["code", "at"]`, references: "" };
const CHANGED: Keys = { unique: `["code", "at", "id"]`, references: `, { onDelete: "cascade" }` };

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

function maintain(project: LoopProject, ...flags: string[]): Promise<string> {
  return ok(project, "partitions", "maintain", "ev", "--allow-protected", ...flags);
}

/** A wider unique that holds the old one needs no OKM1528, and a removal needs nothing. */
async function generate(project: LoopProject, name: string, keys: Keys): Promise<void> {
  const acks = [
    ...(keys === ADDED ? ["OKM1528=the rows are unique"] : []),
    ...(keys.references === undefined ? [] : ["OKM1532=every user exists"]),
  ];
  await ok(project, "generate", name, ...acks.flatMap((ack) => ["--ack", ack]));
}

/** Constraints of each table named like an old partition. */
function oldKeys(url: string): Promise<string[]> {
  return values(
    url,
    `select t.relname as t, c.conname as c from pg_constraint c join pg_class t on t.oid = c.conrelid
     where t.relname in ('${OLD.join("', '")}') and c.contype in ('p', 'u', 'f') order by 1, 2`,
  );
}

function tables(url: string, like = "ev\\_%"): Promise<string[]> {
  return values(
    url,
    `select relname from pg_class where relname like '${like}' and relkind = 'r' order by 1`,
  );
}

/** Whether the unique and the foreign key are on every attached partition and on the parent. */
async function expectKeys(url: string, keys: Keys): Promise<void> {
  const definitions = await values(
    url,
    `select distinct pg_get_constraintdef(c.oid) as d from pg_constraint c
     where c.contype in ('u', 'f') and c.conrelid in (select relid from pg_partition_tree('ev')) order by 1`,
  );
  if (keys.unique === undefined) {
    expect(definitions).toEqual([]);
    return;
  }
  expect(definitions).toHaveLength(2);
  expect(definitions[0]?.includes("ON DELETE CASCADE")).toBe(keys.references !== "");
  expect(definitions[1]).toBe(`UNIQUE (${JSON.parse(keys.unique).join(", ")})`);
  const attached = await values(url, `select count(*) - 1 from pg_partition_tree('ev')`);
  const held = await values(
    url,
    `select count(*) from pg_constraint c where c.contype in ('u', 'f') and c.convalidated
       and c.conparentid <> 0 and c.conrelid in (select relid from pg_partition_tree('ev'))`,
  );
  expect(Number(held[0])).toBe(2 * Number(attached[0]));
}

async function withProject(
  text: string,
  fn: (project: LoopProject, url: string) => Promise<void>,
  through: "apply" | "push" = "apply",
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await withLoopProject(database.url, text, async (project) => {
      if (through === "push") await ok(project, "push");
      else {
        await ok(project, "generate", "init");
        await ok(project, "migrate", "apply");
      }
      await fn(project, database.url);
    });
  } finally {
    await database.close();
  }
}

/** What 0.12.4 did for `then: "drop"`: the partitions leave, and nothing is written. */
async function dropUnrecorded(url: string, names: readonly string[]): Promise<void> {
  await seedRows(
    url,
    names.flatMap((name) => [`alter table ev detach partition ${name}`, `drop table ${name}`]),
  );
}

for (const then of ["drop", "detach"] as const) {
  postgresTest(
    gate,
    `after retain ${then}, a unique and a foreign key are added, changed, and removed, and check is ok after each`,
    async () => {
      await withProject(source(then), async (project, url) => {
        // No user 9: a detached row that would fail the foreign key does not stop apply.
        await seedRows(url, [
          `insert into users (id) values (1)`,
          `insert into ev (id, at, code, "userId") values (1, '${month(-5)}T12:00:00Z', 'a', 9), (2, now(), 'a', 1)`,
        ]);
        await maintain(project);
        expect(await maintain(project)).toContain("nothing to do");
        await ok(project, "check");
        expect(await ok(project, "push", "--dry-run")).toContain("no changes");
        expect(await ok(project, "generate", "none")).toContain("no changes");
        const kept = await oldKeys(url);
        expect(kept).toEqual(then === "drop" ? [] : OLD.map((name) => `${name} ${name}_pkey`));
        let step = 0;
        for (const keys of [ADDED, CHANGED, {}]) {
          step += 1;
          project.write(source(then, keys));
          await generate(project, `s${String(step)}`, keys);
          const file = readdirSync(join(project.dir, "migrations")).find((name) =>
            name.endsWith(`_s${String(step)}.sql`),
          );
          const sql = readFileSync(join(project.dir, "migrations", file ?? ""), "utf8");
          const applied = await ok(project, "migrate", "apply");
          for (const name of OLD) {
            // The file is for every database, so it still names the partition.
            const steps = keys.unique === undefined ? 0 : 1;
            expect(sql.includes(`"${name}"`)).toBe(steps === 1);
            expect(applied.split(`skipped the steps on ${name}`)).toHaveLength(steps + 1);
          }
          expect(applied).not.toContain(NEWEST);
          await expectKeys(url, keys);
          await ok(project, "check");
          await ok(project, "migrate", "verify");
          expect(await ok(project, "migrate", "apply")).toContain("nothing to apply");
        }
        expect(await oldKeys(url)).toEqual(kept);
      });
    },
    240_000,
  );

  postgresTest(
    gate,
    `after retain ${then}, push adds, changes, and removes the same keys`,
    async () => {
      await withProject(
        source(then),
        async (project, url) => {
          await maintain(project);
          const kept = await oldKeys(url);
          for (const keys of [ADDED, CHANGED, {}]) {
            project.write(source(then, keys));
            await ok(project, "push");
            await expectKeys(url, keys);
            await ok(project, "check");
          }
          expect(await oldKeys(url)).toEqual(kept);
        },
        "push",
      );
    },
    240_000,
  );

  postgresTest(
    gate,
    `one migration folder applies where the partition is attached and where retain ${then} removed it`,
    async () => {
      await withProject(source(then), async (retired, retiredUrl) => {
        await withProject(source(then), async (attached, attachedUrl) => {
          await maintain(retired);
          retired.write(source(then, ADDED));
          await generate(retired, "keys", ADDED);
          attached.write(source(then, ADDED));
          cpSync(join(retired.dir, "migrations"), join(attached.dir, "migrations"), {
            recursive: true,
          });
          expect(await ok(retired, "migrate", "apply")).toContain("skipped the steps on");
          expect(await ok(attached, "migrate", "apply")).not.toContain("skipped the steps on");
          expect(await oldKeys(attachedUrl)).toHaveLength(OLD.length * 3);
          await expectKeys(retiredUrl, ADDED);
          await expectKeys(attachedUrl, ADDED);
          const report = (text: string) => text.replaceAll(/^config: .*$/gm, "").trim();
          expect(report(await ok(attached, "check"))).toBe(report(await ok(retired, "check")));
          await ok(attached, "migrate", "verify");
        });
      });
    },
    240_000,
  );
}

postgresTest(
  gate,
  "a table in a namespace drops its old partitions and takes a new unique",
  async () => {
    await withProject(source("drop", {}, "app2"), async (project, url) => {
      await maintain(project);
      await ok(project, "check");
      project.write(source("drop", ADDED, "app2"));
      await generate(project, "keys", ADDED);
      expect(await ok(project, "migrate", "apply")).toContain(`skipped the steps on ${OLD[0]}`);
      await ok(project, "check");
      expect(await values(url, "select count(*) from okm_meta where id like 'retired:%'")).toEqual([
        String(OLD.length),
      ]);
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a partition removed by hand with no row stays a difference, stops apply, and is not recorded inside retain",
  async () => {
    await withProject(source("drop"), async (project, url) => {
      await maintain(project);
      const recent = child(-1);
      await dropUnrecorded(url, [recent]);
      const found = await refused(project, "check");
      expect(found).toContain("OKM1520");
      expect(found).toContain(`create table "public"."${recent}"`);
      expect(found).not.toContain("--record-dropped");
      expect(found).not.toContain(OLD[0]);
      project.write(source("drop", ADDED));
      await generate(project, "keys", ADDED);
      const stopped = await refused(project, "migrate", "apply");
      expect(stopped).toContain(`relation "public.${recent}" does not exist`);
      expect(stopped).not.toContain("--record-dropped");
      // Inside `retain` the flag records nothing: the partition is created again.
      expect(await maintain(project, "--record-dropped", "--dry-run")).toContain(
        `create table "public"."${recent}"`,
      );
    });
  },
  240_000,
);

postgresTest(
  gate,
  "drops 0.12.4 did not record are named with the command that records them, and the stopped apply then ends",
  async () => {
    await withProject(source("drop"), async (project, url) => {
      await dropUnrecorded(url, OLD);
      const command = "okm partitions maintain ev --record-dropped --allow-protected";
      const found = await refused(project, "check");
      expect(found).toContain(`create table "public"."${OLD[0]}"`);
      expect(found).toContain(command);
      expect(await ok(project, "push", "--dry-run")).toContain(command);
      expect(await ok(project, "doctor")).toContain(command);
      project.write(source("drop", ADDED));
      await generate(project, "keys", ADDED);
      const stopped = await refused(project, "migrate", "apply");
      expect(stopped).toContain(`relation "public.${OLD[0]}" does not exist`);
      expect(stopped).toContain(command);
      const recorded = await maintain(project, "--record-dropped");
      for (const name of OLD) expect(recorded).toContain(`'retired:${name}'`);
      expect(recorded).not.toContain("create table");
      expect(await ok(project, "migrate", "apply")).toContain(`skipped the steps on ${OLD[0]}`);
      expect(await values(url, "select count(*) from okm_steps")).toEqual(["0"]);
      await expectKeys(url, ADDED);
      await ok(project, "check");
      expect(await maintain(project, "--record-dropped")).toContain("nothing to do");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a drop that stops at the detach goes on from the pending detach",
  async () => {
    await withProject(source("drop"), async (project, url) => {
      const holder = openPostgres(url);
      const reserved = await holder.reserve();
      try {
        await reserved.unsafe("begin");
        await reserved.unsafe("select count(*) from ev");
        await refused(
          project,
          "partitions",
          "maintain",
          "ev",
          "--allow-protected",
          "--lock-timeout",
          "300",
          "--lock-wait",
          "1s",
        );
        await reserved.unsafe("rollback");
      } finally {
        reserved.release();
        await holder.end({ timeout: 5 });
      }
      expect(await values(url, "select count(*) from pg_inherits where inhdetachpending")).toEqual([
        "1",
      ]);
      expect(await maintain(project)).toContain(`"${OLD[0]}" finalize`);
      expect(await tables(url)).not.toContain(OLD[0]);
      expect(await tables(url)).not.toContain(OLD[1]);
      await ok(project, "check");
      expect(await maintain(project)).toContain("nothing to do");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a drop that stops after the detach drops the table next time, and never a later table of that name",
  async () => {
    await withProject(source("drop"), async (project, url) => {
      const name = OLD[0] ?? "";
      await seedRows(url, [`create view holds as select id from ${name}`]);
      await refused(project, "partitions", "maintain", "ev", "--allow-protected");
      expect(await tables(url)).toContain(name);
      await seedRows(url, [`drop view holds`]);
      await ok(project, "check");
      await refused(project, "partitions", "maintain", "ev");
      expect(await maintain(project)).toContain(`drop table "public"."${name}"`);
      expect(await tables(url)).not.toContain(name);
      // A restored copy is the person's table.
      await seedRows(url, [`create table ${name} (id integer)`]);
      expect(await maintain(project)).toContain("nothing to do");
      expect(await tables(url)).toContain(name);
      await ok(project, "check");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a child recorded and still attached takes the new unique",
  async () => {
    await withProject(source("drop"), async (project, url) => {
      const name = OLD[0] ?? "";
      await seedRows(url, [
        `insert into okm_meta (id, catalog_hash, migration_id) values ('retired:${name}', 'x', 'ev')`,
      ]);
      project.write(source("drop", ADDED));
      await generate(project, "keys", ADDED);
      expect(await ok(project, "migrate", "apply")).not.toContain("skipped the steps on");
      await expectKeys(url, ADDED);
      await ok(project, "check");
    });
  },
  240_000,
);
