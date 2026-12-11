/**
 * `okm migrate verify` on Postgres: replay, previous catalog, head, and lint.
 */

import { expect } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { serializeCatalog } from "../src/contracts/catalog/document.js";
import { OkmError } from "../src/contracts/error.js";
import { allowFlagsOf } from "../packages/harness/src/lifecycle-project.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { POSTGRES_FEATURES } from "../src/tooling/capabilities/postgres.js";
import { CHECK_REPLAY_LIMIT, CHECK_SCHEMA_PREFIX } from "../src/tooling/migrate/check.js";
import { run } from "../src/tooling/migrate/commands.js";

const gate = await loadPostgresGate();
const root = repoRoot();

const ARCHIVABLE_UNIQUE = [
  `import { uuidv4 } from ${JSON.stringify(join(root, "src/runtime/ids/index.ts"))};`,
  `const projects = table("projects", { id: t.id({ default: uuidv4 }), slug: t.text().unique() }, { traits: [archivable()] });`,
  "export const app = schema({ tables: [projects] });",
].join("\n");

postgresTest(
  gate,
  "a clean multi-migration history passes",
  async () => {
    await withProject(async ({ cwd }) => {
      writeSchema(cwd, `table("items", { id: t.integer().primaryKey(), title: t.text() })`);
      await cli(cwd, ["generate", "init"]);
      writeSchema(
        cwd,
        `table("items", { id: t.integer().primaryKey(), title: t.text(), note: t.text().nullable() })`,
      );
      await cli(cwd, ["generate", "note"]);
      const text = await capture(["migrate", "verify"], cwd);
      expect(text.startsWith("ok 2 migrations\n")).toBe(true);
      expect(text).toContain(CHECK_REPLAY_LIMIT);
      expect(text).toBe(`ok 2 migrations\n${CHECK_REPLAY_LIMIT}\n`);
      expect(await scratchSchemas(cwd)).toEqual([]);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "migrate verify applies --statement-timeout",
  async () => {
    await withProject(async ({ cwd }) => {
      writeSchema(cwd, `table("items", { id: t.integer().primaryKey() })`);
      await cli(cwd, ["generate", "init"]);
      const directory = join(cwd, "migrations");
      const sqlName = readdirSync(directory).find((file) => file.endsWith(".sql"));
      if (sqlName === undefined) throw new Error("generate wrote no sql");
      const sqlPath = join(directory, sqlName);
      writeFileSync(sqlPath, `${readFileSync(sqlPath, "utf8").trimEnd()}\n\nselect pg_sleep(1);\n`);
      let message = "";
      try {
        await cli(cwd, ["migrate", "verify", "--statement-timeout", "50"]);
      } catch (error) {
        message = error instanceof Error ? error.message : "";
      }
      expect(message.toLowerCase()).toContain("statement timeout");
    });
  },
  60_000,
);

postgresTest(
  gate,
  "the limit line names foreign key validation and casts",
  async () => {
    await withProject(async ({ cwd }) => {
      writeSchema(cwd, `table("items", { id: t.integer().primaryKey() })`);
      await cli(cwd, ["generate", "init"]);
      const text = await capture(["migrate", "verify"], cwd);
      expect(text.startsWith("ok 1 migrations\n")).toBe(true);
      expect(text).toContain("a foreign key validation");
      expect(text).toContain("or a cast");
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a declared citext extension passes migrate verify before and after apply",
  async () => {
    await withProject(async ({ cwd, url }) => {
      const sql = openPostgres(url);
      try {
        const ready = await sql<{ ok: boolean }[]>`
          select exists (select 1 from pg_available_extensions where name = 'citext') as ok
        `;
        if (ready[0]?.ok !== true) throw new Error("citext is not available on this server");
        writeCitextSchema(cwd);
        await cli(cwd, ["generate", "citext"]);
        const before = await capture(["migrate", "verify"], cwd);
        expect(before.startsWith("ok 1 migrations\n")).toBe(true);
        await cli(cwd, ["migrate", "apply"]);
        const after = await capture(["migrate", "verify"], cwd);
        expect(after.startsWith("ok 1 migrations\n")).toBe(true);
        const provision = await capture(["migrate", "verify", "--provision"], cwd);
        expect(provision.startsWith("ok 1 migrations\n")).toBe(true);
        const placed = await sql<{ schema: string }[]>`
          select n.nspname as schema
          from pg_extension e
          join pg_namespace n on n.oid = e.extnamespace
          where e.extname = 'citext'
        `;
        expect(placed.map((row) => row.schema)).toEqual(["public"]);
        expect(await scratchSchemas(cwd)).toEqual([]);
      } finally {
        await sql.end({ timeout: 5 });
      }
    });
  },
  90_000,
);

postgresTest(
  gate,
  "a declared pg_trgm extension passes migrate verify after apply",
  async () => {
    await withProject(async ({ cwd, url }) => {
      const sql = openPostgres(url);
      try {
        const ready = await sql<{ ok: boolean }[]>`
          select exists (select 1 from pg_available_extensions where name = 'pg_trgm') as ok
        `;
        if (ready[0]?.ok !== true) throw new Error("pg_trgm is not available on this server");
        writeTrigramSchema(cwd);
        await cli(cwd, ["generate", "trgm"]);
        await cli(cwd, ["migrate", "apply"]);
        const after = await capture(["migrate", "verify"], cwd);
        expect(after.startsWith("ok 1 migrations\n")).toBe(true);
        expect(after.toLowerCase()).not.toContain("already exists");
        const provision = await capture(["migrate", "verify", "--provision"], cwd);
        expect(provision.startsWith("ok 1 migrations\n")).toBe(true);
      } finally {
        await sql.end({ timeout: 5 });
      }
    });
  },
  90_000,
);

postgresTest(
  gate,
  "pgcrypto in schema extensions passes migrate verify before and after apply",
  async () => {
    await withProject(async ({ cwd, url }) => {
      const sql = openPostgres(url);
      try {
        const ready = await sql<{ ok: boolean }[]>`
          select exists (select 1 from pg_available_extensions where name = 'pgcrypto') as ok
        `;
        if (ready[0]?.ok !== true) throw new Error("pgcrypto is not available on this server");
        writePgcryptoSchema(cwd);
        await cli(cwd, ["generate", "pgcrypto"]);
        const before = await capture(["migrate", "verify"], cwd);
        expect(before.startsWith("ok 1 migrations\n")).toBe(true);
        expect(before).not.toContain("alter extension");
        await cli(cwd, ["migrate", "apply"]);
        const after = await capture(["migrate", "verify"], cwd);
        expect(after.startsWith("ok 1 migrations\n")).toBe(true);
        expect(after).not.toContain("set schema");
        const provision = await capture(["migrate", "verify", "--provision"], cwd);
        expect(provision.startsWith("ok 1 migrations\n")).toBe(true);
        const placed = await sql<{ schema: string }[]>`
          select n.nspname as schema
          from pg_extension e
          join pg_namespace n on n.oid = e.extnamespace
          where e.extname = 'pgcrypto'
        `;
        expect(placed.map((row) => row.schema)).toEqual(["extensions"]);
      } finally {
        await sql.end({ timeout: 5 });
      }
    });
  },
  90_000,
);

postgresTest(
  gate,
  "ltree in schema extensions applies and accepts a path",
  async () => {
    await withProject(async ({ cwd, url }) => {
      const sql = openPostgres(url);
      try {
        const ready = await sql<{ ok: boolean }[]>`
          select exists (select 1 from pg_available_extensions where name = 'ltree') as ok
        `;
        if (ready[0]?.ok !== true) throw new Error("ltree is not available on this server");
        writeLtreeSchema(cwd);
        await cli(cwd, ["generate", "ltree"]);
        expect((await capture(["migrate", "verify"], cwd)).startsWith("ok 1 migrations\n")).toBe(
          true,
        );
        await cli(cwd, ["migrate", "apply"]);
        await sql`insert into places (path) values ('top.science')`;
        const rows = await sql<{ path: string }[]>`select path::text as path from places`;
        expect(rows.map((row) => row.path)).toEqual(["top.science"]);
      } finally {
        await sql.end({ timeout: 5 });
      }
    });
  },
  90_000,
);

postgresTest(
  gate,
  "a pending migration that drops the column and then the extension passes check and apply (N-98)",
  async () => {
    await withProject(async ({ cwd, url }) => {
      const sql = openPostgres(url);
      try {
        writeCitextSchema(cwd, { id: true });
        await cli(cwd, ["generate", "citext"]);
        await cli(cwd, ["migrate", "apply"]);
        writeSchema(cwd, `table("people", { id: t.integer().primaryKey() })`);
        await generateWithErrors(cwd, ["generate", "drop-citext"]);
        const path = migrationPath(cwd, ".sql");
        const drafted = readFileSync(path, "utf8");
        expect(drafted).toContain('drop extension "citext"');
        writeFileSync(path, allowAll(drafted));
        const before = await extensionPlacement(sql);
        expect(before).toEqual([{ name: "citext", schema: "public" }]);
        expect(await capture(["migrate", "verify"], cwd)).toStartWith(
          `ok 2 migrations\n${CHECK_REPLAY_LIMIT}\n`,
        );
        expect(await extensionPlacement(sql)).toEqual(before);
        expect(await scratchSchemas(cwd)).toEqual([]);
        expect(await capture(["migrate", "apply"], cwd)).toContain("applied 0002_drop-citext");
        expect(await extensionPlacement(sql)).toEqual([]);
        expect(await capture(["migrate", "verify"], cwd)).toStartWith(
          `ok 2 migrations\n${CHECK_REPLAY_LIMIT}\n`,
        );
        expect((await capture(["check"], cwd)).endsWith("ok\n")).toBe(true);
      } finally {
        await sql.end({ timeout: 5 });
      }
    });
  },
  90_000,
);

postgresTest(
  gate,
  "a hand-written index expression is not drift after apply (N-53)",
  async () => {
    const cases = [
      {
        name: "upper",
        expression: 'using gin ("a" GIN_TRGM_OPS)',
        columns: ["a"],
        extension: true,
      },
      {
        name: "btree",
        expression: 'using btree ("a" text_pattern_ops, "n" int4_ops)',
        columns: ["a", "n"],
        extension: false,
      },
      {
        name: "comment",
        expression: 'using btree ("a" text_pattern_ops) /* gin_trgm_ops */',
        columns: ["a"],
        extension: false,
      },
    ];
    for (const item of cases) {
      await withProject(async ({ cwd, url }) => {
        const sql = openPostgres(url);
        try {
          if (item.extension) {
            const ready = await sql<{ ok: boolean }[]>`
              select exists (select 1 from pg_available_extensions where name = 'pg_trgm') as ok
            `;
            if (ready[0]?.ok !== true) throw new Error("pg_trgm is not available on this server");
          }
          writeHandIndex(cwd, item.expression, item.columns, item.extension);
          await cli(cwd, ["generate", "init"]);
          await cli(cwd, ["migrate", "apply"]);
          expect((await capture(["check"], cwd)).endsWith("ok\n")).toBe(true);
          expect(await capture(["migrate", "verify"], cwd)).toStartWith(
            `ok 1 migrations\n${CHECK_REPLAY_LIMIT}\n`,
          );
        } finally {
          await sql.end({ timeout: 5 });
        }
      });
    }
  },
  120_000,
);

postgresTest(
  gate,
  "migrate verify names an extension version mismatch (N-101)",
  async () => {
    await withProject(async ({ cwd, url }) => {
      const sql = openPostgres(url);
      try {
        const versions = await sql<{ version: string }[]>`
          select version
          from pg_available_extension_versions
          where name = 'citext'
          order by version
        `;
        const newest = versions.at(-1)?.version;
        const older = versions.map((row) => row.version).find((version) => version !== newest);
        if (older === undefined || newest === undefined || !/^\d+(?:\.\d+)*$/.test(older)) {
          throw new Error("citext needs two versions to show a pin mismatch");
        }
        writeCitextPin(cwd, newest);
        await cli(cwd, ["generate", "init"]);
        await sql.unsafe(`create extension citext version '${older}'`);
        const error = await rejected(["migrate", "verify"], cwd);
        expect(error.code).toBe("OKM1812");
        expect(error.message).toContain(`needs ${newest}`);
        expect(error.message).toContain(`has ${older}`);
        expect(error.message).toContain("okm ext verify");
        expect(error.fix.summary).toContain("okm ext verify");
        expect(error.message).not.toContain("Regenerate the migration");
      } finally {
        await sql.end({ timeout: 5 });
      }
    });
  },
  90_000,
);

postgresTest(
  gate,
  "migrate apply honors minPostgres (N-115)",
  async () => {
    await withProject(async ({ cwd, url }) => {
      const sql = openPostgres(url);
      try {
        const rows = await sql<{ n: string }[]>`select current_setting('server_version_num') as n`;
        const major = Math.floor(Number(rows[0]?.n ?? "0") / 10_000);
        if (major >= 18) return;
        writeMinPostgres(cwd, 18);
        await cli(cwd, ["generate", "init"]);
        const error = await rejected(["migrate", "apply"], cwd);
        expect(error.code).toBe("OKM1802");
        const found = await sql<{ name: string | null }[]>`
          select to_regclass('public.u')::text as name
        `;
        expect(found[0]?.name ?? null).toBeNull();
      } finally {
        await sql.end({ timeout: 5 });
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "migrate apply refuses a registry entry with OKM1860 (N-115)",
  async () => {
    await withProject(async ({ cwd }) => {
      writeSchema(cwd, `table("u", { id: t.identity(), meta: t.jsonb() })`);
      await cli(cwd, ["generate", "init"]);
      const entry = POSTGRES_FEATURES["type.jsonb"] as {
        support: string;
        since?: string;
        alternative?: string;
      };
      const saved = { ...entry };
      try {
        Object.assign(entry, {
          support: "refused",
          since: "99",
          alternative: "Store the value as text.",
        });
        const error = await rejected(["migrate", "apply"], cwd);
        expect(error.code).toBe("OKM1860");
      } finally {
        for (const key of Object.keys(entry)) {
          delete entry[key as keyof typeof entry];
        }
        Object.assign(entry, saved);
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  'a default that spells schema "public" inside a string passes check and apply (N-99)',
  async () => {
    await withProject(async ({ cwd, url }) => {
      const sql = openPostgres(url);
      try {
        writeSchema(
          cwd,
          `table("notes", { id: t.integer().primaryKey(), hint: t.text().default('see schema "public"') })`,
        );
        await cli(cwd, ["generate", "init"]);
        expect(readFileSync(migrationPath(cwd, ".sql"), "utf8")).toContain(`'see schema "public"'`);
        expect(await capture(["migrate", "verify"], cwd)).toStartWith(
          `ok 1 migrations\n${CHECK_REPLAY_LIMIT}\n`,
        );
        await cli(cwd, ["migrate", "apply"]);
        const stored = await sql<{ expression: string }[]>`
          select pg_get_expr(d.adbin, d.adrelid) as expression
          from pg_attrdef d
          where d.adrelid = 'public.notes'::regclass
        `;
        expect(stored[0]?.expression).toContain(`see schema "public"`);
        expect(await capture(["migrate", "verify"], cwd)).toStartWith(
          `ok 1 migrations\n${CHECK_REPLAY_LIMIT}\n`,
        );
      } finally {
        await sql.end({ timeout: 5 });
      }
    });
  },
  90_000,
);

postgresTest(
  gate,
  "an edited stored catalog fails history verification and names the steps",
  async () => {
    await withProject(async ({ cwd }) => {
      writeSchema(cwd, `table("items", { id: t.integer().primaryKey(), title: t.text() })`);
      await cli(cwd, ["generate", "init"]);
      writeSchema(
        cwd,
        `table("items", { id: t.integer().primaryKey(), title: t.text(), extra: t.text().nullable() })`,
      );
      const catalog = await catalogOfSchema(cwd);
      writeFileSync(migrationPath(cwd, ".catalog.json"), catalog);
      const error = await rejected(["migrate", "verify"], cwd);
      expect(error.code).toBe("OKM1547");
      expect(error.message).toContain("0001_init");
      expect(error.message).toContain("history differs");
      expect(error.message).toContain("extra");
      expect(await scratchSchemas(cwd)).toEqual([]);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "two migrations generated from the same parent fail as a fork",
  async () => {
    await withProject(async ({ cwd }) => {
      writeSchema(cwd, `table("posts", { id: t.integer().primaryKey() })`);
      await cli(cwd, ["generate", "posts"]);
      const postsSql = readFileSync(migrationPath(cwd, ".sql"), "utf8");
      const postsCatalog = readFileSync(migrationPath(cwd, ".catalog.json"), "utf8");
      const postsSchema = readFileSync(join(cwd, "schema.ts"), "utf8");
      rmSync(join(cwd, "migrations"), { recursive: true, force: true });
      writeSchema(cwd, `table("items", { id: t.integer().primaryKey() })`);
      await cli(cwd, ["generate", "items"]);
      writeFileSync(join(cwd, "migrations", "0002_posts.sql"), postsSql);
      writeFileSync(join(cwd, "migrations", "0002_posts.catalog.json"), postsCatalog);
      writeFileSync(join(cwd, "schema.ts"), postsSchema);
      const error = await rejected(["migrate", "verify"], cwd);
      expect(error.code).toBe("OKM1547");
      expect(error.message).toContain(
        "migration 0002_posts was generated from a different parent than 0001_items",
      );
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a column drop labelled expand fails the previous catalog, and contract passes",
  async () => {
    await withProject(async ({ cwd }) => {
      writeSchema(
        cwd,
        `table("items", { id: t.integer().primaryKey(), note: t.text().nullable() })`,
      );
      await cli(cwd, ["generate", "init"]);
      writeSchema(cwd, `table("items", { id: t.integer().primaryKey() })`);
      await generateWithErrors(cwd, ["generate", "drop"]);
      const sqlPath = join(cwd, "migrations", "0002_drop.sql");
      const original = allowDrop(readFileSync(sqlPath, "utf8"));
      writeFileSync(sqlPath, original.replaceAll("-- class: contract", "-- class: expand"));
      const expand = await rejected(["migrate", "verify"], cwd);
      expect(expand.code).toBe("OKM1548");
      expect(expand.message).toContain("0002_drop");
      expect(expand.message).toContain("classified expand");
      writeFileSync(sqlPath, original);
      expect(await capture(["migrate", "verify"], cwd)).toStartWith(
        `ok 2 migrations\n${CHECK_REPLAY_LIMIT}\n`,
      );
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a stale head fails and the fix says to run okm generate",
  async () => {
    await withProject(async ({ cwd }) => {
      writeSchema(cwd, `table("items", { id: t.integer().primaryKey() })`);
      await cli(cwd, ["generate", "init"]);
      writeSchema(
        cwd,
        `table("items", { id: t.integer().primaryKey(), note: t.text().nullable() })`,
      );
      const error = await rejected(["migrate", "verify"], cwd);
      expect(error.code).toBe("OKM1549");
      expect(error.fix.summary).toContain("okm generate");
    });
  },
  60_000,
);

postgresTest(
  gate,
  "an unreasoned drop fails lint, and an override lets it pass",
  async () => {
    await withProject(async ({ cwd }) => {
      await writeDrop(cwd);
      const bare = await rejected(["migrate", "verify"], cwd);
      expect(bare.code).toBe("OKM1510");
      expect(bare.message).toContain("OKM1512");
      const sqlPath = join(cwd, "migrations", "0002_drop.sql");
      writeFileSync(sqlPath, allowDrop(readFileSync(sqlPath, "utf8")));
      const allowed = await capture(["migrate", "verify"], cwd);
      expect(allowed).toStartWith(`ok 2 migrations\n${CHECK_REPLAY_LIMIT}\n`);
      expect(allowed).toContain("allow 0002_drop step 1 OKM1512 destructive DESTRUCTIVE: ");
      expect(allowed).not.toContain("OKM2300");
    });
  },
  60_000,
);

postgresTest(
  gate,
  "lintFrom skips migrations before that id",
  async () => {
    await withProject(async ({ cwd }) => {
      await writeDrop(cwd);
      writeSchema(
        cwd,
        `table("items", { id: t.integer().primaryKey(), note: t.text().nullable() })`,
      );
      await cli(cwd, ["generate", "restore"]);
      const bare = await rejected(["migrate", "verify"], cwd);
      expect(bare.code).toBe("OKM1510");
      writeConfig(cwd, { lintFrom: "0003_restore" });
      expect(await cli(cwd, ["migrate", "verify"])).toBe(
        `ok 3 migrations\n${CHECK_REPLAY_LIMIT}\n`,
      );
    });
  },
  60_000,
);

postgresTest(
  gate,
  "migrate verify lists every okm-allow line and warns on a weak reason",
  async () => {
    await withProject(async ({ cwd }) => {
      await writeDrop(cwd);
      const sqlPath = migrationPath(cwd, ".sql");
      writeFileSync(
        sqlPath,
        allowDrop(readFileSync(sqlPath, "utf8")).replace("the column is unused", "ok"),
      );
      const text = await capture(["migrate", "verify"], cwd);
      expect(text.startsWith(`ok 2 migrations\n${CHECK_REPLAY_LIMIT}\n`)).toBe(true);
      expect(text).toContain(
        "warning OKM2300 0002_drop step 1: override OKM1512 (destructive) reason is only stop-list words",
      );
      expect(text).toContain("allow 0002_drop step 1 OKM1512 destructive DESTRUCTIVE: ");
      const json = await jsonOf(cwd, ["migrate", "verify", "--json"]);
      expect(json.exit).toBe(0);
      expect(json.warnings.map((item) => item.code)).toEqual(["OKM2300"]);
      expect(json.data.allows.map((item) => [item.migration, item.step, item.code])).toEqual([
        ["0002_drop", 1, "OKM1512"],
      ]);
      expect(json.data.allows[0]?.reason.text).toBe("ok");
      expect(json.data.text).toBe(text);
      expect(await scratchSchemas(cwd)).toEqual([]);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a protected target is refused, and --allow-protected is not a flag",
  async () => {
    await withProject(async ({ cwd, url }) => {
      writeSchema(cwd, `table("items", { id: t.integer().primaryKey() })`, { protected: true });
      const refused = await rejected(["migrate", "verify"], cwd);
      expect(refused.code).toBe("OKM1850");
      expect(refused.message).toContain("throwaway");
      expect(refused.fix.summary).toContain("throwaway");
      const bypass = await rejected(["migrate", "verify", "--allow-protected"], cwd);
      expect(bypass.code).toBe("OKM1895");
      expect(bypass.message).toContain("Unknown flag");
      const sql = openPostgres(url);
      try {
        const rows = await sql<{ nspname: string }[]>`
        select nspname from pg_namespace where nspname like ${`${CHECK_SCHEMA_PREFIX}%`}
      `;
        expect(rows.map((row) => row.nspname)).toEqual([]);
      } finally {
        await sql.end({ timeout: 5 });
      }
    });
  },
  30_000,
);

postgresTest(
  gate,
  "the clean create-from-empty fixture history passes",
  async () => {
    await withProject(async ({ cwd }) => {
      writeSchema(cwd, `table("tasks", { id: t.identity(), title: t.text() })`);
      await cli(cwd, ["generate", "tasks"]);
      expect(await capture(["migrate", "verify"], cwd)).toBe(
        `ok 1 migrations\n${CHECK_REPLAY_LIMIT}\n`,
      );
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a declared view replays and passes",
  async () => {
    await withProject(async ({ cwd }) => {
      writeModule(
        cwd,
        [
          `const tasks = table("tasks", { id: t.identity(), status: t.text() });`,
          "export const app = schema({",
          "  tables: [tasks],",
          `  views: [view("open_tasks", { tables: [] }, (q) => q.sql({ columns: [{ name: "id", type: t.bigint() }], query: ${JSON.stringify(" SELECT id\n   FROM tasks\n  WHERE status <> 'done'::text;")} }))],`,
          "});",
        ].join("\n"),
      );
      await cli(cwd, ["generate", "init"]);
      expect(await capture(["migrate", "verify"], cwd)).toBe(
        `ok 1 migrations\n${CHECK_REPLAY_LIMIT}\n`,
      );
      expect(await scratchSchemas(cwd)).toEqual([]);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a function that takes a schema enum replays and passes",
  async () => {
    await withProject(async ({ cwd }) => {
      writeModule(
        cwd,
        [
          `const tasks = table("tasks", { id: t.identity(), status: t.enum("task_status", ["todo", "done"]) });`,
          `const isOpen = fn("task_is_open", { arguments: [{ name: "status", type: t.custom({ sqlType: "task_status", encode: (value) => String(value), decode: (wire) => wire }) }], returns: t.boolean(), language: "sql", volatility: "immutable", body: sql\`select status <> 'done'::task_status\` });`,
          "export const app = schema({ tables: [tasks], functions: [isOpen] });",
        ].join("\n"),
      );
      await cli(cwd, ["generate", "init"]);
      expect(await capture(["migrate", "verify"], cwd)).toBe(
        `ok 1 migrations\n${CHECK_REPLAY_LIMIT}\n`,
      );
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a view that calls a declared function passes okm check",
  async () => {
    await withProject(async ({ cwd }) => {
      writeModule(
        cwd,
        [
          `const tasks = table("tasks", { id: t.identity(), status: t.text() });`,
          `const isOpen = fn("is_open", { arguments: [{ name: "status", type: t.text() }], returns: t.boolean(), language: "sql", volatility: "immutable", body: sql\`select status <> 'done'\` });`,
          "export const app = schema({",
          "  tables: [tasks],",
          "  functions: [isOpen],",
          `  views: [view("open_tasks", { tables: [] }, (q) => q.sql({ columns: [{ name: "id", type: t.bigint() }], query: ${JSON.stringify(" SELECT id\n   FROM tasks\n  WHERE is_open(status);")} }))],`,
          "});",
        ].join("\n"),
      );
      await cli(cwd, ["generate", "init"]);
      await capture(["migrate", "apply"], cwd);
      expect(await capture(["check"], cwd)).toBe("ok\n");
      expect(await capture(["migrate", "verify"], cwd)).toBe(
        `ok 1 migrations\n${CHECK_REPLAY_LIMIT}\n`,
      );
    });
  },
  60_000,
);

postgresTest(
  gate,
  "an archivable table with a unique column has no drift",
  async () => {
    await withProject(async ({ cwd }) => {
      writeModule(cwd, ARCHIVABLE_UNIQUE);
      await cli(cwd, ["generate", "init"]);
      await capture(["migrate", "apply"], cwd);
      expect(await capture(["check"], cwd)).toBe("ok\n");
      expect(await capture(["migrate", "verify"], cwd)).toBe(
        `ok 1 migrations\n${CHECK_REPLAY_LIMIT}\n`,
      );
    });
  },
  60_000,
);

postgresTest(
  gate,
  "an archivable unique index stored with the old predicate is not drift",
  async () => {
    await withProject(async ({ cwd }) => {
      writeModule(cwd, ARCHIVABLE_UNIQUE);
      await cli(cwd, ["generate", "init"]);
      const printed = '("archivedAt" IS NULL)';
      const old = '"archivedAt" is null';
      const sqlPath = migrationPath(cwd, ".sql");
      const catalogPath = migrationPath(cwd, ".catalog.json");
      writeFileSync(sqlPath, readFileSync(sqlPath, "utf8").replaceAll(printed, old));
      const json = (text: string): string => JSON.stringify(text).slice(1, -1);
      writeFileSync(
        catalogPath,
        readFileSync(catalogPath, "utf8").replaceAll(json(printed), json(old)),
      );
      await capture(["migrate", "apply"], cwd);

      expect(await capture(["check"], cwd)).toBe("ok\n");
      const history = await rejected(["migrate", "verify"], cwd);
      expect(history.code).toBe("OKM1549");
    });
  },
  90_000,
);

postgresTest(
  gate,
  "a comment-prefixed truncate fails migrate verify and apply (QA-H3)",
  async () => {
    await withProject(async ({ cwd }) => {
      writeSchema(cwd, `table("logs", { id: t.integer().primaryKey() })`);
      await cli(cwd, ["generate", "init"]);
      const sqlPath = migrationPath(cwd, ".sql");
      writeFileSync(sqlPath, `${readFileSync(sqlPath, "utf8")}\n/* note */ truncate logs;\n`);
      const proc = Bun.spawn(["bun", join(root, "src/tooling/cli.ts"), "migrate", "verify"], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      const stderr = await new Response(proc.stderr).text();
      const code = await proc.exited;
      expect(code).not.toBe(0);
      expect(stderr).toContain("OKM1510");
      expect(stderr).toContain("OKM1542");
      const applied = await rejected(["migrate", "apply"], cwd);
      expect(applied.code).toBe("OKM1510");
      expect(applied.message).toContain("OKM1542");
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a composite and path schema generates, applies, and replays",
  async () => {
    await withProject(async ({ cwd }) => {
      writeTenancySchema(cwd);
      await cli(cwd, ["generate", "init"]);
      const sql = readFileSync(migrationPath(cwd, ".sql"), "utf8");
      expect(sql).toContain('"organization_id"');
      expect(sql).toContain('"workspace_id"');
      expect(sql).toContain("projects");
      expect(await cli(cwd, ["migrate", "apply"])).toContain("applied");
      expect(await cli(cwd, ["migrate", "verify"])).toBe(
        `ok 1 migrations\n${CHECK_REPLAY_LIMIT}\n`,
      );
    });
  },
  60_000,
);

function writeTenancySchema(cwd: string): void {
  const source = (path: string): string => JSON.stringify(join(root, path));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { index, one, schema, t, table } from ${source("src/dialects/pg/index.ts")};`,
      `import { compositeTenancy, via } from ${source("src/runtime/tenancy/index.ts")};`,
      'const tenancy = compositeTenancy({ key: ["organizationId", "workspaceId"], type: "uuid" });',
      "const organizations = table(",
      '  "organizations",',
      "  { id: t.uuid().primaryKey(), name: t.text() },",
      "  { indexes: (columns) => [index((columns as typeof columns & { organizationId: typeof columns.id }).organizationId)] },",
      ");",
      "const documents = table(",
      '  "documents",',
      '  { id: t.uuid().primaryKey(), title: t.text().unique(), folderId: t.uuid().references("organizations") },',
      "  { indexes: (columns) => {",
      "    const handle = columns as typeof columns & { organizationId: typeof columns.id; workspaceId: typeof columns.id };",
      "    return [index(handle.organizationId, handle.workspaceId)];",
      "  } },",
      ");",
      "const projects = table(",
      '  "projects",',
      '  { id: t.uuid().primaryKey(), name: t.text(), organizationId: t.uuid().references("organizations") },',
      '  { tenancy: via("organization"), relations: { organization: one("organizations", "organizationId") } },',
      ");",
      'export const app = schema({ casing: "snake", tenancy, tables: [organizations, documents, projects] });',
      "",
    ].join("\n"),
  );
}

async function writeDrop(cwd: string): Promise<void> {
  writeSchema(cwd, `table("items", { id: t.integer().primaryKey(), note: t.text().nullable() })`);
  await cli(cwd, ["generate", "init"]);
  writeSchema(cwd, `table("items", { id: t.integer().primaryKey() })`);
  await generateWithErrors(cwd, ["generate", "drop"]);
}

function allowDrop(sql: string): string {
  return sql.replace(
    /^(alter table .* drop column .*)$/m,
    "-- okm-allow OKM1512: the column is unused\n$1",
  );
}

/** Puts an `okm-allow` line with a reason above every statement a drop plan drafted. */
function allowAll(text: string): string {
  return text
    .split("\n")
    .flatMap((line) =>
      /^(alter table .* drop column |drop extension )/.test(line)
        ? [
            `-- okm-allow ${line.startsWith("drop") ? "OKM1517" : "OKM1512"}: nothing else uses it`,
            line,
          ]
        : [line],
    )
    .join("\n");
}

async function extensionPlacement(
  sql: ReturnType<typeof openPostgres>,
): Promise<readonly { readonly name: string; readonly schema: string }[]> {
  return sql<{ name: string; schema: string }[]>`
    select e.extname as name, n.nspname as schema
    from pg_extension e
    join pg_namespace n on n.oid = e.extnamespace
    where e.extname = 'citext'
  `;
}

function migrationPath(cwd: string, suffix: ".sql" | ".catalog.json"): string {
  const directory = join(cwd, "migrations");
  const name = readdirSync(directory)
    .filter((file) => file.endsWith(suffix))
    .sort()
    .at(-1);
  if (name === undefined) throw new Error(`no ${suffix} in ${directory}`);
  return join(directory, name);
}

async function catalogOfSchema(cwd: string): Promise<string> {
  const imported: unknown = await import(
    `${pathToFileURL(join(cwd, "schema.ts")).href}?edit=${Date.now()}`
  );
  const record = imported as { app?: { catalog?: unknown } };
  const source = record.app?.catalog;
  if (source === undefined) throw new Error("schema.ts must export app");
  return serializeCatalog(source as Parameters<typeof serializeCatalog>[0]);
}

async function scratchSchemas(cwd: string): Promise<readonly string[]> {
  const url = databaseUrl(cwd);
  const sql = openPostgres(url);
  try {
    const rows = await sql<{ nspname: string }[]>`
      select nspname from pg_namespace where nspname like ${`${CHECK_SCHEMA_PREFIX}%`}
    `;
    return rows.map((row) => row.nspname);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function databaseUrl(cwd: string): string {
  const text = readFileSync(join(cwd, "okmodel.config.ts"), "utf8");
  const match = /postgres:\/\/[^"']+/.exec(text);
  if (match === null) throw new Error("config has no database url");
  return match[0];
}

async function withProject(
  body: (context: { cwd: string; url: string }) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const cwd = mkdtempSync(join(tmpdir(), "okm-check-"));
  try {
    writeConfig(cwd, { url: database.url });
    await body({ cwd, url: database.url });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    await database.close();
  }
}

function writeSchema(
  cwd: string,
  tables: string,
  options?: { readonly protected?: boolean },
): void {
  writeModule(cwd, `export const app = schema({\n  tables: [${tables}],\n});`);
  if (options?.protected === true) writeConfig(cwd, { protected: true });
}

function writeTrigramSchema(cwd: string): void {
  const source = (path: string): string => JSON.stringify(join(root, path));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { index, schema, t, table } from ${source("src/dialects/pg/index.ts")};`,
      `import { pgTrgm } from ${source("src/dialects/pg/ext/pg-trgm.ts")};`,
      "const trigram = pgTrgm();",
      "export const app = schema({",
      '  tables: [table("docs", { id: t.id(), body: t.text() }, { indexes: (c) => [index(c.body.ops(trigram.ops.gin)).using("gin")] })],',
      "  extensions: [trigram],",
      "});",
      "",
    ].join("\n"),
  );
}

function writeLtreeSchema(cwd: string): void {
  const source = (path: string): string => JSON.stringify(join(root, path));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, t, table } from ${source("src/dialects/pg/index.ts")};`,
      `import { extension } from ${source("src/dialects/pg/ext/index.ts")};`,
      "export const app = schema({",
      '  tables: [table("places", { id: t.identity(), path: t.ltree() })],',
      '  extensions: [extension("ltree", { namespace: "extensions" })],',
      "});",
      "",
    ].join("\n"),
  );
}

function writePgcryptoSchema(cwd: string): void {
  const source = (path: string): string => JSON.stringify(join(root, path));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, t, table } from ${source("src/dialects/pg/index.ts")};`,
      `import { extension } from ${source("src/dialects/pg/ext/index.ts")};`,
      "export const app = schema({",
      '  tables: [table("users", { id: t.id() })],',
      '  extensions: [extension("pgcrypto", { namespace: "extensions" })],',
      "});",
      "",
    ].join("\n"),
  );
}

function writeCitextSchema(cwd: string, options?: { readonly id?: boolean }): void {
  const id = options?.id === true ? "id: t.integer().primaryKey(), " : "";
  const source = (path: string): string => JSON.stringify(join(root, path));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, t, table } from ${source("src/dialects/pg/index.ts")};`,
      `import { extension } from ${source("src/dialects/pg/ext/index.ts")};`,
      "export const app = schema({",
      `  tables: [table("people", { ${id}email: t.citext() })],`,
      "  extensions: [extension('citext')],",
      "});",
      "",
    ].join("\n"),
  );
}

function writeHandIndex(
  cwd: string,
  expression: string,
  columns: readonly string[],
  extension: boolean,
): void {
  const source = (path: string): string => JSON.stringify(join(root, path));
  const lines = [
    `import { schema, t, table } from ${source("src/dialects/pg/index.ts")};`,
    `import { buildIndex } from ${source("src/dialects/pg/table.ts")};`,
  ];
  if (extension) lines.push(`import { pgTrgm } from ${source("src/dialects/pg/ext/pg-trgm.ts")};`);
  lines.push(
    `const ix = buildIndex({ columns: ${JSON.stringify(columns)}, expression: ${JSON.stringify(expression)} });`,
    "export const app = schema({",
    '  tables: [table("docs", { id: t.id(), a: t.text(), n: t.integer() }, { indexes: () => [ix] })],',
    extension ? "  extensions: [pgTrgm()]," : "",
    "});",
    "",
  );
  writeFileSync(join(cwd, "schema.ts"), lines.filter((line) => line.length > 0).join("\n"));
}

function writeCitextPin(cwd: string, version: string): void {
  const source = (path: string): string => JSON.stringify(join(root, path));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, t, table } from ${source("src/dialects/pg/index.ts")};`,
      `import { extension } from ${source("src/dialects/pg/ext/index.ts")};`,
      "export const app = schema({",
      '  tables: [table("people", { id: t.identity(), email: t.citext() })],',
      `  extensions: [extension("citext", { version: ${JSON.stringify(version)} })],`,
      "});",
      "",
    ].join("\n"),
  );
}

function writeMinPostgres(cwd: string, major: number): void {
  const source = (path: string): string => JSON.stringify(join(root, path));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, t, table } from ${source("src/dialects/pg/index.ts")};`,
      "export const app = schema({",
      `  minPostgres: ${String(major)},`,
      '  tables: [table("u", { id: t.uuid().primaryKey() })],',
      "});",
      "",
    ].join("\n"),
  );
}

function writeModule(cwd: string, body: string): void {
  const source = (path: string): string => JSON.stringify(join(root, path));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, sql, t, table } from ${source("src/dialects/pg/index.ts")};`,
      `import { fn } from ${source("src/dialects/pg/fn/index.ts")};`,
      `import { view } from ${source("src/dialects/pg/view/index.ts")};`,
      `import { archivable } from ${source("src/runtime/traits/index.ts")};`,
      body,
      "",
    ].join("\n"),
  );
}

function writeConfig(
  cwd: string,
  options: { readonly url?: string; readonly protected?: boolean; readonly lintFrom?: string },
): void {
  const url = options.url ?? databaseUrl(cwd);
  const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
  const target =
    options.protected === true
      ? `{ url: ${JSON.stringify(url)}, protected: true }`
      : JSON.stringify(url);
  const lint =
    options.lintFrom === undefined ? "" : `  lintFrom: ${JSON.stringify(options.lintFrom)},\n`;
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${migrate};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      '  migrations: "./migrations",',
      `  database: ${target},`,
      lint.trimEnd(),
      "});",
      "",
    ]
      .filter((line) => line.length > 0)
      .join("\n"),
  );
}

async function cli(cwd: string, argv: readonly string[]): Promise<string> {
  const script = [
    `import { OkmError } from ${JSON.stringify(join(root, "src/contracts/error.ts"))};`,
    `import { run } from ${JSON.stringify(join(root, "src/tooling/migrate/commands.ts"))};`,
    "const lines = [];",
    "try {",
    `  await run(${JSON.stringify(argv)}, { cwd: ${JSON.stringify(cwd)}, stdout: (text) => lines.push(text) });`,
    "  process.stdout.write(lines.join(''));",
    "} catch (error) {",
    "  process.stdout.write(lines.join(''));",
    "  if (error instanceof OkmError) {",
    "    process.stderr.write(`error ${error.code}: ${error.message}\\n${error.fix.summary}\\n`);",
    "  }",
    "  process.exitCode = 1;",
    "}",
  ].join("\n");
  const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) throw new Error(stderr.length > 0 ? stderr : stdout);
  return stdout;
}

/**
 * Writes the migration `okm generate` refuses, with its acknowledgements removed.
 *
 * Generate writes nothing until each error step is acknowledged. These tests
 * check what lint, check, and apply do with a file that is not, as a
 * hand-edited or merged file would be. The helper acknowledges the steps,
 * then strips the `okm-allow` lines it wrote.
 */
async function generateWithErrors(cwd: string, argv: readonly string[]): Promise<string> {
  try {
    return await cli(cwd, argv);
  } catch (error) {
    await cli(cwd, [...argv, ...allowFlagsOf(error)]);
    const directory = join(cwd, "migrations");
    const sql = readdirSync(directory)
      .filter((file) => file.endsWith(".sql"))
      .sort()
      .at(-1);
    if (sql === undefined) throw error;
    const path = join(directory, sql);
    writeFileSync(path, readFileSync(path, "utf8").replace(/^-- okm-allow .*\n/gm, ""));
    return `${path}\n`;
  }
}

async function capture(argv: readonly string[], cwd: string): Promise<string> {
  const lines: string[] = [];
  await run(argv, { cwd, stdout: (text) => lines.push(text) });
  return lines.join("");
}

async function jsonOf(
  cwd: string,
  argv: readonly string[],
): Promise<{
  readonly exit: number;
  readonly warnings: readonly { readonly code?: string }[];
  readonly data: {
    readonly text: string;
    readonly allows: readonly {
      readonly migration: string;
      readonly step: number;
      readonly code: string;
      readonly reason: { readonly text: string };
    }[];
  };
}> {
  const proc = Bun.spawn(["bun", join(root, "src/tooling/cli.ts"), ...argv], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;
  return JSON.parse(stdout) as Awaited<ReturnType<typeof jsonOf>>;
}

async function rejected(argv: readonly string[], cwd: string): Promise<OkmError> {
  try {
    await run(argv, { cwd, stdout: () => {} });
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error(`${argv.join(" ")} should have failed`);
}
