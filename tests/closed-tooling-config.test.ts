/**
 * `okm check` on real config files: a key or a value the config does not take is OKM1120 with
 * the accepted set and a fix that names what to write, instead of a setting that vanishes.
 *
 * Each case writes `okmodel.config.ts` into a temp project and runs the real `okm` entry point.
 * Nothing here opens a database: the refusal comes before any target is read.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";

import { repoRoot } from "../scripts/root.js";
import { okm } from "./cli-output-harness.js";

const root = repoRoot();
const dirs: string[] = [];
const URL = '"postgres://okm:okm@127.0.0.1:1/okm"';

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(config: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "okm-closed-config-"));
  dirs.push(cwd);
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
      'export const app = schema({ tables: [table("tasks", { id: t.integer().primaryKey() })] });',
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
      `export default defineConfig({ schema: "./schema.ts", ${config} } as never);`,
      "",
    ].join("\n"),
  );
  return cwd;
}

/** What each config must say: the sentence, then the pieces of the fix. */
const REFUSED: readonly (readonly [
  label: string,
  config: string,
  message: string,
  fix: readonly string[],
])[] = [
  [
    "a fleet target with protectd is refused, so it is never silently unprotected",
    `fleet: { targets: [{ name: "a", url: ${URL}, protectd: true }] }`,
    "defineConfig() fleet.targets[0] does not accept the option `protectd`.",
    ["Accepted options: name, url, tags, protected.", "Did you mean `protected`?"],
  ],
  [
    "a fleet target with a protected that is not a boolean",
    `fleet: { targets: [{ name: "a", url: ${URL}, protected: "yes" }] }`,
    'defineConfig() fleet.targets[0] does not accept `"yes"` for the option `protected`.',
    ["Pass true or false."],
  ],
  [
    "a role key that is a typo of password",
    'roles: { migration: { name: "m", pasword: "x" }, app: { name: "a" } }',
    "defineConfig() roles.migration does not accept the option `pasword`.",
    [
      "Accepted options: name, env, connectionLimit, validUntil, memberOf, bypassRls.",
      "never a password",
      "okm roles set-password",
    ],
  ],
  [
    "a role key that is a typo of connectionLimit",
    'roles: { migration: { name: "m" }, app: { name: "a", connectionLimt: 3 } }',
    "defineConfig() roles.app does not accept the option `connectionLimt`.",
    ["Accepted options: name, env, connectionLimit,", "Did you mean `connectionLimit`?"],
  ],
  [
    "a custom role named like reporting",
    'roles: { migration: { name: "m" }, app: { name: "a" }, repoting: { name: "c" } }',
    "defineConfig() roles does not accept the role key `repoting`.",
    [
      "`repoting` is within a typo of the reserved key `reporting`.",
      "Use `reporting`, or choose a custom role name that is not close to a reserved key.",
    ],
  ],
  [
    "a membership with a key it does not take",
    'roles: { migration: { name: "m" }, app: { name: "a", memberOf: [{ role: "x", inheritt: true }] } }',
    "defineConfig() roles.app.memberOf does not accept the option `inheritt`.",
    ["Accepted options: role, inherit, set, admin.", "Did you mean `inherit`?"],
  ],
  [
    "a negative lock timeout",
    "timeouts: { lock: -5 }",
    "defineConfig() timeouts `lock` must be a duration",
    ['Pass lock: "30s", or a number of milliseconds.'],
  ],
  [
    "a namespace that is not a schema name",
    'namespace: "Bad Name; drop"',
    'defineConfig() does not accept `"Bad Name; drop"` for the option `namespace`.',
    ["letters, digits, _ and $", '63 characters at most, such as "billing".'],
  ],
  [
    "a fleet parallel of zero",
    `fleet: { targets: [{ name: "a", url: ${URL} }], parallel: 0 }`,
    "defineConfig() fleet does not accept `0` for the option `parallel`.",
    ["Pass parallel: 4, a whole number from 1 up."],
  ],
  [
    "a fleet key it does not take",
    `fleet: { targets: [{ name: "a", url: ${URL} }], parallell: 2 }`,
    "defineConfig() fleet does not accept the option `parallell`.",
    ["Accepted options: targets, canary, parallel, perHost,", "Did you mean `parallel`?"],
  ],
  [
    "a grants key that is not a role key",
    'roles: { migration: { name: "m" }, app: { name: "a" } }, grants: { reportng: "read" }',
    "defineConfig() grants does not accept the option `reportng`.",
    ["Each key is a key of `roles`, or `public`.", "Accepted options: migration, app, public."],
  ],
  [
    "a grants value that is not a schema privilege",
    'roles: { migration: { name: "m" }, app: { name: "a" } }, grants: { app: "write" }',
    'defineConfig() grants does not accept `"write"` for the role `app`.',
    ['Pass "read", or a list of "usage" and "create".'],
  ],
];

for (const [label, config, message, fix] of REFUSED) {
  test(`okm check: ${label}`, () => {
    const ran = okm(project(config), ["check"]);
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toContain("OKM1120");
    expect(ran.stderr).toContain(message);
    for (const part of fix) expect(ran.stderr).toContain(part);
  });
}

test("okm check: a config that uses every key it takes passes", () => {
  const cwd = project(
    [
      'namespace: "billing",',
      "timeouts: { lock: 5, statement: 30 },",
      "backfill: { batchSize: 100 },",
      "roles: {",
      '  migration: { name: "m", env: "MIGRATE_URL" },',
      '  app: { name: "a", env: "APP_URL", connectionLimit: 5 },',
      '  reporting: { name: "r" },',
      '  worker: { name: "w", memberOf: [{ role: "a", inherit: true }] },',
      "},",
      'grants: { app: "read", reporting: ["usage"] },',
      "fleet: {",
      `  targets: [{ name: "a", url: ${URL}, tags: { region: "eu" }, protected: true }],`,
      '  canary: 1, parallel: 2, perHost: 1, maxFailures: "10%",',
      '  groups: [{ name: "eu", match: () => true, parallel: 1 }],',
      "  onResult: () => undefined,",
      "},",
    ].join("\n"),
  );
  // No `database` or `targets`, so the comparison is skipped and only the config and lint run.
  const ran = okm(cwd, ["check"]);
  expect(ran.stderr).not.toContain("error");
  expect(ran.code).toBe(0);
  expect(ran.stdout.trimEnd().endsWith("ok")).toBe(true);
});
