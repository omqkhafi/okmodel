/**
 * The shape of `defineConfig` (OKM1120).
 *
 * `loadConfig` calls {@link checkConfig} before any command reads the file, so a key the config
 * does not take, such as `databse` for `database`, fails the command instead of leaving the
 * database out. `fleet`, its targets, and `grants` are checked here. `roles` and `warnings` keep
 * their own checks, which `loadConfig` runs next.
 */

import { closedKeys, refuseValue, requireDuration } from "../../contracts/option.js";
import { checkFleet } from "./fleet-config.js";

const WHERE = "defineConfig()";

const TOP = [
  "schema",
  "tables",
  "migrations",
  "out",
  "database",
  "targets",
  "allowPooler",
  "listen",
  "timeouts",
  "lintFrom",
  "namespace",
  "external",
  "backfill",
  "roles",
  "grants",
  "raw",
  "warnings",
  "fleet",
];

/** Options whose value is a string. */
const TEXT = ["schema", "tables", "migrations", "out", "listen", "lintFrom", "namespace"];

/** Old keys, by the object that held them. */
const RENAMED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  backfill: { pauseMs: "pause", statementTimeoutMs: "statementTimeout" },
};

/** Options whose value is an object, and the keys it takes. */
const NUMBERS: Readonly<Record<string, readonly string[]>> = {
  timeouts: ["lock", "statement"],
  backfill: ["batchSize", "pause", "statementTimeout"],
};

/** A schema name `okm` can put in SQL: an unquoted Postgres identifier, 63 bytes at most. */
const NAMESPACE = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;

/**
 * Refuses a key or a value the config does not take.
 *
 * @param config - The default export of the config file
 * @throws OKM1120 naming the key, with the accepted set and a close name when there is one
 */
export function checkConfig(config: Readonly<Record<string, unknown>>): void {
  closedKeys(WHERE, config, TOP, undefined, { listenUrl: "listen" });
  for (const key of TEXT) {
    const value = config[key];
    if (value !== undefined && typeof value !== "string") {
      refuseValue(WHERE, `the option \`${key}\``, value, `Pass ${key} as a string.`);
    }
  }
  if (typeof config.namespace === "string" && !NAMESPACE.test(config.namespace)) {
    refuseValue(
      WHERE,
      "the option `namespace`",
      config.namespace,
      'Pass a schema name of letters, digits, _ and $ that starts with a letter or _ and has 63 characters at most, such as "billing".',
    );
  }
  if (config.allowPooler !== undefined && typeof config.allowPooler !== "boolean") {
    refuseValue(WHERE, "the option `allowPooler`", config.allowPooler, "Pass true or false.");
  }
  for (const [key, keys] of Object.entries(NUMBERS)) {
    const value = shapeOf(config, key, keys, RENAMED[key]);
    if (value === undefined) continue;
    if (key === "backfill") {
      const size = value.batchSize;
      if (size !== undefined && typeof size !== "number") {
        refuseValue(`${WHERE} backfill`, "the option `batchSize`", size, "Pass a number.");
      }
      if (value.pause !== undefined) requireDuration(value.pause, `${WHERE} backfill`, "pause");
      if (value.statementTimeout !== undefined) {
        requireDuration(value.statementTimeout, `${WHERE} backfill`, "statementTimeout");
      }
      continue;
    }
    for (const name of keys) {
      if (value[name] !== undefined) requireDuration(value[name], `${WHERE} ${key}`, name);
    }
  }
  const raw = shapeOf(config, "raw", ["include"]);
  if (raw?.include !== undefined && !isStrings(raw.include)) {
    refuseValue(`${WHERE} raw`, "the option `include`", raw.include, "Pass a list of globs.");
  }
  if (config.external !== undefined && !isStrings(config.external)) {
    refuseValue(WHERE, "the option `external`", config.external, "Pass a list of paths.");
  }
  checkFleet(shapeOf(config, "fleet", undefined), `${WHERE} fleet`);
  checkGrants(config.grants, config.roles);
  target(config.database, "database");
  const targets = shapeOf(config, "targets", undefined);
  for (const [name, value] of Object.entries(targets ?? {})) target(value, `targets.${name}`);
}

/**
 * `grants`: a role key, or `public`, to `"read"` or a list of `"usage"` and `"create"`.
 *
 * With `roles` in the config, a key must be one of its keys. Without `roles`, a grant is OKM1910
 * when the plan reads it, so the keys are not judged here.
 */
function checkGrants(grants: unknown, roles: unknown): void {
  if (grants === undefined) return;
  const where = `${WHERE} grants`;
  if (typeof grants !== "object" || grants === null || Array.isArray(grants)) {
    refuseValue(
      WHERE,
      "the option `grants`",
      grants,
      'Pass grants as an object keyed by role, such as { app: "read" }.',
    );
  }
  if (typeof roles === "object" && roles !== null) {
    const keys = Object.keys(roles).filter(
      (key) => (roles as Record<string, unknown>)[key] !== undefined,
    );
    closedKeys(where, grants, [...keys, "public"], "Each key is a key of `roles`, or `public`.");
  }
  for (const [role, value] of Object.entries(grants)) {
    const privileges = value === "read" ? [] : Array.isArray(value) ? value : [value];
    for (const privilege of privileges) {
      if (privilege !== "usage" && privilege !== "create") {
        refuseValue(
          where,
          `the role \`${role}\``,
          privilege,
          'Pass "read", or a list of "usage" and "create".',
        );
      }
    }
  }
}

/** One target: a URL, or `{ url, protected }`. */
function target(value: unknown, key: string): void {
  if (value === undefined || typeof value === "string") return;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuseValue(WHERE, `the option \`${key}\``, value, "Pass a URL, or { url, protected }.");
  }
  closedKeys(`${WHERE} ${key}`, value, ["url", "protected"]);
  const record = value as Record<string, unknown>;
  if (typeof record.url !== "string" || record.url.length === 0) {
    refuseValue(WHERE, `the option \`${key}.url\``, record.url, "Pass url as a Postgres URL.");
  }
  if (record.protected !== undefined && typeof record.protected !== "boolean") {
    refuseValue(
      WHERE,
      "the option `protected`",
      record.protected,
      "Pass true or false. A protected target refuses contract and push work.",
    );
  }
}

/** The object at `key`, refused when it is not one or has a key outside `keys`. */
function shapeOf(
  config: Readonly<Record<string, unknown>>,
  key: string,
  keys: readonly string[] | undefined,
  renamed?: Readonly<Record<string, string>>,
): Readonly<Record<string, unknown>> | undefined {
  const value = config[key];
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuseValue(WHERE, `the option \`${key}\``, value, `Pass ${key} as an object.`);
  }
  if (keys !== undefined) closedKeys(`${WHERE} ${key}`, value, keys, undefined, renamed);
  return value as Readonly<Record<string, unknown>>;
}

function isStrings(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
