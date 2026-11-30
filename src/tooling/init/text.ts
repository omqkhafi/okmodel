/**
 * File bodies `okm init` writes.
 *
 * The schema uses the public `okmodel/pg` builders. The client reads
 * `process.env.DATABASE_URL` and has no fallback URL and no credential.
 */

import { CONFIG_FILE } from "../migrate/paths.js";
import { migrationGitAttributes } from "../migrate/project.js";
import type { InitDriver, InitSupportedTenancy, InitTime } from "./guards.js";

/** Connect import and whether `connect` returns a promise. */
const DRIVERS: Readonly<
  Record<InitDriver, { readonly specifier: string; readonly await: boolean }>
> = {
  postgresjs: { specifier: "okmodel/pg/postgresjs", await: false },
  pg: { specifier: "okmodel/pg/pg", await: false },
  "bun-sql": { specifier: "okmodel/pg/bun", await: false },
  pglite: { specifier: "okmodel/pg/pglite", await: true },
  neon: { specifier: "okmodel/pg/neon", await: true },
};

/** npm package for a driver, when the driver is not built into the runtime. */
export const DRIVER_PACKAGES: Readonly<Partial<Record<InitDriver, string>>> = {
  postgresjs: "postgres",
  pg: "pg",
  pglite: "@electric-sql/pglite",
  neon: "@neondatabase/serverless",
};

/**
 * `.gitattributes` body shared with `okm generate init`.
 *
 * @returns The file text
 */
export function initGitAttributes(): string {
  return migrationGitAttributes();
}

/**
 * Lines added to `.gitignore`.
 *
 * `.okm` is not listed. `okm init` writes `.okm/init.json`, and that file is
 * committed. `.env` is listed because init never writes it and it can hold a
 * URL.
 *
 * @returns The lines, without a trailing blank
 */
export function gitignoreEntries(): readonly string[] {
  return [".env", ".env.local"];
}

/**
 * `okmodel.config.ts` body.
 *
 * `lint` is described in a comment. `defineConfig` does not accept that field.
 * `database` is set only when `DATABASE_URL` is a non-empty string, so an
 * offline `okm check` has no target to dial.
 *
 * @param dir - Base directory for `schema.ts`, such as `db`
 * @param baseSpecifier - Import of `okmodel.base.ts`. Omitted for one package
 * @returns The file text
 */
export function configText(dir: string, baseSpecifier?: string): string {
  const schema = `./${dir}/schema.ts`;
  if (baseSpecifier === undefined) {
    return `import { defineConfig } from "okmodel/migrate";

// \`database\` is one target named default. A protected target is
// \`{ url, protected: true }\` and refuses non-expand work (OKM1850).
// Several environments use \`targets\`. Pass --target when there is more
// than one. Omitting it is OKM1853.
// Reviewed migrations are linted strict (lint: { migrations: "strict" }).
// \`okm init\` writes this file. \`okm generate init\` writes the first migration.

const database = process.env.DATABASE_URL;

export default defineConfig({
  schema: ${JSON.stringify(schema)},
  migrations: "./migrations",
  ...(typeof database === "string" && database.length > 0 ? { database } : {}),
});
`;
  }
  return `import { defineConfig } from "okmodel/migrate";
import { settings } from ${JSON.stringify(baseSpecifier)};

// Targets stay in this package. Shared lint, roles, and target names
// live in okmodel.base.ts. That file has no database URL and no protected flag.

const database = process.env.DATABASE_URL;

export default defineConfig({
  ...settings,
  schema: ${JSON.stringify(schema)},
  migrations: "./migrations",
  ...(typeof database === "string" && database.length > 0 ? { database } : {}),
});
`;
}

/**
 * `okmodel.base.ts` body.
 *
 * Shared lint, roles, and target names. No database URL and no protected flag.
 *
 * @returns The file text
 */
export function baseText(): string {
  return `// Shared settings. Each package names its own targets in okmodel.config.ts.
// This file has no database URL and no protected flag.

export const settings = {
  lint: { migrations: "strict" },
  roles: {
    migration: { name: "migration", env: "OKM_MIGRATE_URL" },
    app: { name: "app", env: "OKM_APP_URL" },
  },
};
`;
}

/**
 * `schema.ts` body.
 *
 * The example table is `users`. Column tenancy adds `tenantId`; the table
 * does not declare that column.
 *
 * @param tenancy - `none` or `column`
 * @param time - `defaults.time`
 * @returns The file text
 */
export function schemaText(tenancy: InitSupportedTenancy, time: InitTime = "iso"): string {
  const tenancyImport =
    tenancy === "column" ? 'import { columnTenancy } from "okmodel/tenancy";\n' : "";
  const tenancyField =
    tenancy === "column" ? '\n  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),' : "";
  return `${tenancyImport}import type {} from "okmodel";
import { schema, table, t } from "okmodel/pg";

// The type-only import above lets the declare module block below resolve under tsc.
// Example table. Delete \`users\` and take it out of \`tables\` when you add your own.
// Requires PostgreSQL 15 or newer (minPostgres: 15).

export const users = table("users", {
  id: t.id(),
  email: t.text(),
  createdAt: t.timestamptz(),
});

export const app = schema({
  minPostgres: 15,
  tables: [users],${tenancyField}
  // Date and time columns: "iso" strings, "date" (JS Date), or "temporal",
  // which needs a Temporal global (Node 26+, Bun 1.4+, or a polyfill).
  defaults: { time: ${JSON.stringify(time)} },
});

declare module "okmodel" {
  interface Register {
    readonly schema: typeof app;
  }
}
`;
}

/**
 * `tsconfig.json` body, written only when the project has none.
 *
 * `allowImportingTsExtensions` is what the generated `./schema.ts` imports need.
 * TypeScript 6 includes no `@types` package by default, so one that is installed is named.
 *
 * @param dir - Base directory for the schema and the client
 * @param types - `@types` packages found in the project
 * @returns The file text
 */
export function tsconfigText(dir: string, types: readonly string[]): string {
  const options = [
    '"target": "ES2022"',
    '"module": "ESNext"',
    '"moduleResolution": "Bundler"',
    '"strict": true',
    '"noEmit": true',
    '"allowImportingTsExtensions": true',
    '"skipLibCheck": true',
    ...(types.length === 0 ? [] : [`"types": ${JSON.stringify(types)}`]),
  ];
  const include = [...new Set([dir, CONFIG_FILE])];
  return `{
  "compilerOptions": {
    ${options.join(",\n    ")}
  },
  "include": ${JSON.stringify(include)}
}
`;
}

/**
 * `client.ts` body for the detected driver.
 *
 * @param driver - Selected driver
 * @returns The file text
 */
export function clientText(driver: InitDriver): string {
  const spec = DRIVERS[driver];
  const call = spec.await ? "await connect" : "connect";
  return `import { connect } from ${JSON.stringify(spec.specifier)};

import { app } from "./schema.ts";

const url = process.env.DATABASE_URL;
if (url === undefined || url.length === 0) {
  throw new Error("DATABASE_URL is not set");
}

// Defaults. The library leaves them off until this object is set.
// find 100: find, descendants, ancestors. include 20: to-many include.
// page 50: page(). groupBy 500: grouped aggregate. max 1000: ceiling.
// .all(reason) reads past them. A limit on the call wins.
export const db = ${call}(url, {
  schema: app,
  ${LIMITS_OBJECT}
});
`;
}

/** The `limits` object `okm init` writes on `connect`. */
const LIMITS_OBJECT = "limits: { find: 100, include: 20, page: 50, groupBy: 500, max: 1000 },";

/**
 * Whether `text` already passes `limits` to `connect`.
 *
 * @param text - Client source
 * @returns `true` when a `limits` property is present
 */
export function clientHasLimits(text: string): boolean {
  return /\blimits\s*:/.test(text);
}

/**
 * The block init prints when a generated client has no `limits`.
 *
 * @param path - Project-relative client path
 * @returns The hint, including the snippet and `okm init --limits`
 */
export function limitsHint(path: string): string {
  return [
    `${path} has no limits. The library does not set them on its own.`,
    "Add this to connect:",
    `  ${LIMITS_OBJECT}`,
    "find 100: find, descendants, ancestors. include 20: to-many include.",
    "page 50: page(). groupBy 500: grouped aggregate. max 1000: ceiling.",
    ".all(reason) reads past them. A limit on the call wins.",
    `okm init --limits applies this when ${path} is still the file init wrote.`,
  ].join("\n");
}

/**
 * Script command prefix for one package manager.
 *
 * Bun uses \`bun run --bun okm\` so the \`okm\` bin runs on Bun. npm uses
 * \`npx\`. pnpm and yarn use \`dlx\`.
 *
 * @param pm - Package manager
 * @returns The prefix, without a trailing space
 */
export function scriptPrefix(pm: "bun" | "pnpm" | "yarn" | "npm"): string {
  switch (pm) {
    case "bun":
      return "bun run --bun okm";
    case "pnpm":
      return "pnpm dlx okm";
    case "yarn":
      return "yarn dlx okm";
    case "npm":
      return "npx okm";
  }
}

/**
 * The commands a finished init prints, in the package manager's syntax.
 *
 * The first migration is written before it is planned or applied.
 *
 * @param pm - Package manager
 * @returns Exactly four lines
 */
export function nextSteps(
  pm: "bun" | "pnpm" | "yarn" | "npm",
): readonly [string, string, string, string] {
  const prefix = scriptPrefix(pm);
  return [
    `${prefix} check`,
    `${prefix} generate init`,
    `${prefix} migrate plan`,
    `${prefix} migrate apply`,
  ];
}

/** Script names init adds when they are absent. There is no describe script. */
export const INIT_SCRIPTS = ["db:check", "db:plan", "db:apply", "db:status"] as const;

/**
 * Script body for one {@link INIT_SCRIPTS} name.
 *
 * @param pm - Package manager
 * @param name - Script name
 * @returns The command
 */
export function scriptCommand(
  pm: "bun" | "pnpm" | "yarn" | "npm",
  name: (typeof INIT_SCRIPTS)[number],
): string {
  const prefix = scriptPrefix(pm);
  switch (name) {
    case "db:check":
      return `${prefix} check`;
    case "db:plan":
      return `${prefix} migrate plan`;
    case "db:apply":
      return `${prefix} migrate apply`;
    case "db:status":
      return `${prefix} migrate status`;
  }
}
