/**
 * `okm pull` writes a named foreign key against the emitted table key (decision:import-drizzle-keeps-export-and-foreign-key-names).
 *
 * A key with its own constraint name goes in `foreignKeys`, and `references.table` has to be the
 * key `table()` was given. Under `--casing snake` that key is `userProfiles`, not the SQL name
 * `user_profiles`, so a name that is not the key compiled to no foreign key at all and baseline
 * planned `drop constraint`. Each casing, then `generate init` and `migrate baseline`, on a real server.
 */

import { expect } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { run } from "../src/tooling/migrate/commands.js";

const gate = await loadPostgresGate();
const root = repoRoot();

/** A named key, a default-named key, a composite key, a named self reference, and a default self reference. */
const SCHEMA = `
  create table user_profiles (
    id integer primary key,
    handle text not null
  );
  create table posts (
    id integer primary key,
    profile_id integer not null,
    author_id integer not null,
    parent_post_id integer,
    reply_to_id integer,
    constraint posts_author_fk foreign key (profile_id) references user_profiles (id),
    foreign key (author_id) references user_profiles (id) on delete cascade,
    foreign key (parent_post_id) references posts (id),
    constraint posts_reply_fk foreign key (reply_to_id) references posts (id)
  );
  create table org_members (
    user_id integer not null,
    org_id integer not null,
    primary key (user_id, org_id)
  );
  create table member_notes (
    id integer primary key,
    user_id integer not null,
    org_id integer not null,
    foreign key (user_id, org_id) references org_members (user_id, org_id)
  )`;

const CASINGS: readonly (readonly string[])[] = [[], ["--casing", "snake"], ["--casing", "camel"]];

for (const casing of CASINGS) {
  const label = casing[1] ?? "default";
  postgresTest(
    gate,
    `pull ${label}, generate init, and baseline keep every foreign key`,
    async () => {
      const database = await createIsolatedDatabase();
      const cwd = mkdtempSync(join(tmpdir(), "okm-pull-casing-fk-"));
      try {
        writeConfig(cwd, database.url);
        linkOkmodel(cwd);
        await exec(database.url, SCHEMA);
        await cli(cwd, ["pull", ...casing]);
        await cli(cwd, ["generate", "init"]);
        expect(await cli(cwd, ["migrate", "baseline"])).toContain("baselined");
        expect(await cli(cwd, ["migrate", "verify"])).toMatch(/^ok /);
        const written = readdirSync(join(cwd, "tables"))
          .map((name) => readFileSync(join(cwd, "tables", name), "utf8"))
          .join("\n");
        expect(written).toContain("posts_author_fk");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        await database.close();
      }
    },
    120_000,
  );
}

async function exec(url: string, statement: string): Promise<void> {
  const sql = openPostgres(url);
  try {
    await sql.unsafe(statement);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function linkOkmodel(cwd: string): void {
  const directory = join(cwd, "node_modules");
  mkdirSync(directory, { recursive: true });
  symlinkSync(root, join(directory, "okmodel"));
}

function writeConfig(cwd: string, url: string): void {
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from "okmodel/migrate";`,
      "export default defineConfig({",
      `  schema: "./schema.ts",`,
      `  tables: "./tables",`,
      `  migrations: "./migrations",`,
      `  database: ${JSON.stringify(url)},`,
      "});",
      "",
    ].join("\n"),
  );
}

async function cli(cwd: string, argv: readonly string[]): Promise<string> {
  let out = "";
  await run(argv, {
    cwd,
    stdout: (text) => {
      out += text;
    },
  });
  return out;
}
