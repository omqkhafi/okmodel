/**
 * Startup query text for `public` and for a placed catalog namespace.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OkmError } from "../src/contracts/error.js";
import { HISTORY_COLUMNS } from "../src/runtime/compat-words.js";
import { recordedNamespace, startupSearchPath } from "../src/runtime/namespace.js";
import { historySql, versionQuery, versionSql } from "../src/runtime/server-check.js";
import { buildProject } from "../src/tooling/migrate/project.js";
import { repoRoot } from "../scripts/root.js";

const PUBLIC_QUERY =
  "select current_setting('server_version_num'), version(), (select (xpath('//catalog_hash/text()', query_to_xml('select catalog_hash from \"public\".okm_meta where id = ''head''', true, false, '')))[1]::text where to_regclass('\"public\".okm_meta') is not null), current_setting('DateStyle'), current_setting('IntervalStyle'), current_setting('extra_float_digits'), exists (select 1 from pg_catalog.pg_subscription where subdbid = (select oid from pg_catalog.pg_database where datname = current_database()))";

const ORDER =
  "order by regexp_replace(migration_id, '^(provisioned|baselined)@', ''), step_index, migration_id";
const PUBLIC_HISTORY = `select migration_id, class, catalog_hash from "public".okm_history ${ORDER}`;

test("public qualifies okm_meta and okm_history like every other namespace", () => {
  expect(versionQuery).toBe(PUBLIC_QUERY);
  expect(versionSql("public")).toBe(versionQuery);
  expect(historySql("public")).toBe(PUBLIC_HISTORY);
  const empty = mkdtempSync(join(tmpdir(), "okm-ns-"));
  expect(recordedNamespace(empty)).toBe("public");
  writeFileSync(join(empty, "namespace"), "public\n");
  expect(recordedNamespace(empty)).toBe("public");
  expect(startupSearchPath({ catalogDir: empty })).toBeUndefined();
  rmSync(empty, { recursive: true, force: true });
});

test("a placed namespace qualifies okm_meta and okm_history", () => {
  const dir = mkdtempSync(join(tmpdir(), "okm-ns-"));
  writeFileSync(join(dir, "namespace"), "billing\n");
  expect(recordedNamespace(dir)).toBe("billing");
  const version = versionSql("billing");
  expect(version).toContain(`to_regclass('"billing".okm_meta')`);
  expect(version).toContain(`select catalog_hash from "billing".okm_meta where id = ''head''`);
  expect(version).not.toBe(versionQuery);
  expect(startupSearchPath({ catalogDir: dir })).toBe('"billing"');
  expect(startupSearchPath({ catalogDir: dir, searchPath: "a, b" })).toBe("a, b");
  expect(historySql("billing")).toBe(
    `select migration_id, class, catalog_hash from "billing".okm_history ${ORDER}`,
  );
  expect(historySql('a"b')).toBe(
    `select migration_id, class, catalog_hash from "a""b".okm_history ${ORDER}`,
  );
  writeFileSync(join(dir, "namespace"), "bill\ning\n");
  const broken = (() => {
    try {
      recordedNamespace(dir);
      return undefined;
    } catch (error) {
      return error;
    }
  })();
  expect(broken).toBeInstanceOf(OkmError);
  if (broken instanceof OkmError) expect(broken.code).toBe("OKM1122");
  rmSync(dir, { recursive: true, force: true });
});

test("okm build writes .okm/namespace only for a non-public catalog", async () => {
  const root = repoRoot();
  const cwd = mkdtempSync(join(tmpdir(), "okm-build-ns-"));
  try {
    writeFileSync(
      join(cwd, "schema.ts"),
      [
        `import { schema, t, table } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
        'export const notes = table("notes", { id: t.integer() });',
        "export default schema({ tables: [notes] });",
        "",
      ].join("\n"),
    );
    writeConfig(cwd, "billing");
    await buildProject(cwd);
    expect(readFileSync(join(cwd, ".okm", "namespace"), "utf8")).toBe("billing\n");
    const pub = mkdtempSync(join(tmpdir(), "okm-build-pub-"));
    writeFileSync(join(pub, "schema.ts"), readFileSync(join(cwd, "schema.ts")));
    writeConfig(pub, undefined);
    await buildProject(pub);
    expect(existsSync(join(pub, ".okm", "namespace"))).toBe(false);
    writeFileSync(join(pub, ".okm", "namespace"), "billing\n");
    await Bun.sleep(2);
    await buildProject(pub);
    expect(existsSync(join(pub, ".okm", "namespace"))).toBe(false);
    rmSync(pub, { recursive: true, force: true });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

function writeConfig(cwd: string, namespace: string | undefined): void {
  const migrate = JSON.stringify(join(repoRoot(), "src/tooling/migrate/index.ts"));
  const line = namespace === undefined ? "" : `  namespace: ${JSON.stringify(namespace)},\n`;
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${migrate};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      line.trimEnd(),
      "});",
      "",
    ]
      .filter((item) => item.length > 0)
      .join("\n"),
  );
}

test("the startup query quotes the relation as a literal, and the inner statement as another", () => {
  // A name with a quote: each literal doubles it once. The inner statement is quoted as a whole.
  const quoted = versionSql("it's");
  expect(quoted).toContain(`to_regclass('"it''s".okm_meta')`);
  expect(quoted).toContain(
    `query_to_xml('select catalog_hash from "it''s".okm_meta where id = ''head''', true, false, '')`,
  );
  // A backslash makes each literal an E string with the backslash doubled.
  const slashed = versionSql(String.raw`a\b`);
  expect(slashed).toContain(String.raw`to_regclass(E'"a\\b".okm_meta')`);
  expect(slashed).toContain(
    String.raw`query_to_xml(E'select catalog_hash from "a\\b".okm_meta where id = ''head''', true, false, '')`,
  );
});

test("the history query reads only the columns apply grants", () => {
  const granted = new Set(HISTORY_COLUMNS.split(", "));
  const read = historySql("public")
    .replaceAll(/'[^']*'|"public"\.okm_history/g, "")
    .match(/[a-z]+(?:_[a-z]+)*/g)
    ?.filter((word) => !["select", "from", "order", "by", "regexp_replace"].includes(word));
  expect(new Set(read)).toEqual(granted);
});
