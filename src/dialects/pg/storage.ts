/**
 * Table storage: unlogged, fillfactor, and per-table autovacuum.
 *
 * The catalog stores `unlogged` only when it is true, fillfactor as an
 * integer, and autovacuum values as canonical text under the SQL parameter
 * name. A table that omits `storage` keeps the hash it had before this
 * option existed.
 *
 * decision:table-storage-unlogged-fillfactor-autovacuum
 */

import { OkmError, throwNamed } from "../../contracts/error.js";
import type { TableStorage } from "../../contracts/catalog/types.js";
import { definition } from "./misuse.js";

/**
 * Per-table autovacuum parameters.
 *
 * Names are the `autovacuum_*` storage parameters with the prefix removed
 * and the rest in camel case. Each value is checked against the range
 * PostgreSQL 15 through 19 accept on a table.
 */
export type TableAutovacuumOptions = {
  readonly enabled?: boolean;
  readonly vacuumThreshold?: number;
  readonly vacuumScaleFactor?: number;
  readonly vacuumInsertThreshold?: number;
  readonly vacuumInsertScaleFactor?: number;
  readonly analyzeThreshold?: number;
  readonly analyzeScaleFactor?: number;
  readonly vacuumCostDelay?: number;
  readonly vacuumCostLimit?: number;
  readonly freezeMinAge?: number;
  readonly freezeMaxAge?: number;
  readonly freezeTableAge?: number;
  readonly multixactFreezeMinAge?: number;
  readonly multixactFreezeMaxAge?: number;
  readonly multixactFreezeTableAge?: number;
};

/**
 * Storage declared on `table()`.
 *
 * `unlogged: false` is the default and is not stored. Fillfactor is an
 * integer from 10 to 100. Autovacuum names outside {@link TableAutovacuumOptions}
 * are refused.
 */
export type TableStorageOptions = {
  readonly unlogged?: boolean;
  readonly fillfactor?: number;
  readonly autovacuum?: TableAutovacuumOptions;
};

type ParamKind = "bool" | "int" | "real";

type Param = {
  readonly sql: string;
  readonly camel: string;
  readonly kind: ParamKind;
  readonly min?: number;
  readonly max?: number;
};

/**
 * Storage parameters PostgreSQL 15 through 19 accept on a table, and the
 * camelCase name `table()` takes.
 *
 * `log_autovacuum_min_duration` is not in this list: it does not start with
 * `autovacuum_`. Ranges were read from the server, not from the GUC default.
 */
const PARAMS: readonly Param[] = [
  { sql: "autovacuum_enabled", camel: "enabled", kind: "bool" },
  {
    sql: "autovacuum_vacuum_threshold",
    camel: "vacuumThreshold",
    kind: "int",
    min: 0,
    max: 2147483647,
  },
  {
    sql: "autovacuum_vacuum_scale_factor",
    camel: "vacuumScaleFactor",
    kind: "real",
    min: 0,
    max: 100,
  },
  {
    sql: "autovacuum_vacuum_insert_threshold",
    camel: "vacuumInsertThreshold",
    kind: "int",
    min: -1,
    max: 2147483647,
  },
  {
    sql: "autovacuum_vacuum_insert_scale_factor",
    camel: "vacuumInsertScaleFactor",
    kind: "real",
    min: 0,
    max: 100,
  },
  {
    sql: "autovacuum_analyze_threshold",
    camel: "analyzeThreshold",
    kind: "int",
    min: 0,
    max: 2147483647,
  },
  {
    sql: "autovacuum_analyze_scale_factor",
    camel: "analyzeScaleFactor",
    kind: "real",
    min: 0,
    max: 100,
  },
  { sql: "autovacuum_vacuum_cost_delay", camel: "vacuumCostDelay", kind: "real", min: 0, max: 100 },
  {
    sql: "autovacuum_vacuum_cost_limit",
    camel: "vacuumCostLimit",
    kind: "int",
    min: 1,
    max: 10000,
  },
  { sql: "autovacuum_freeze_min_age", camel: "freezeMinAge", kind: "int", min: 0, max: 1000000000 },
  {
    sql: "autovacuum_freeze_max_age",
    camel: "freezeMaxAge",
    kind: "int",
    min: 100000,
    max: 2000000000,
  },
  {
    sql: "autovacuum_freeze_table_age",
    camel: "freezeTableAge",
    kind: "int",
    min: 0,
    max: 2000000000,
  },
  {
    sql: "autovacuum_multixact_freeze_min_age",
    camel: "multixactFreezeMinAge",
    kind: "int",
    min: 0,
    max: 1000000000,
  },
  {
    sql: "autovacuum_multixact_freeze_max_age",
    camel: "multixactFreezeMaxAge",
    kind: "int",
    min: 10000,
    max: 2000000000,
  },
  {
    sql: "autovacuum_multixact_freeze_table_age",
    camel: "multixactFreezeTableAge",
    kind: "int",
    min: 0,
    max: 2000000000,
  },
];

const STORAGE_KEYS = ["unlogged", "fillfactor", "autovacuum"] as const;

/** Comment on a fillfactor or autovacuum change. The statement does not rewrite existing rows. */
const METADATA = "/* metadata-only for existing rows */";

/**
 * CamelCase autovacuum names, sorted.
 *
 * @returns The names `storage.autovacuum` accepts
 */
export function autovacuumOptionNames(): readonly string[] {
  return PARAMS.map((param) => param.camel).sort();
}

/**
 * Compiles a `storage` option into the catalog value.
 *
 * An empty object and `unlogged: false` with no other key compile to
 * `undefined`, so the table hash does not change. A partitioned parent is
 * refused: PostgreSQL 18 and 19 reject an unlogged partitioned table, 15 to
 * 17 do not apply `SET UNLOGGED` to the parent, and no version accepts
 * fillfactor or autovacuum on the parent.
 *
 * @param value - The author option. `undefined` compiles to `undefined`
 * @param where - Table name used in the error, such as `Table pageCache`
 * @param partitioned - True when the table declares `partition`
 * @returns The catalog value, or `undefined` when nothing is stored
 */
export function compileTableStorage(
  value: unknown,
  where: string,
  partitioned: boolean,
): TableStorage | undefined {
  if (value === undefined) return undefined;
  const record = plain(value, `${where} storage`);
  for (const key of Object.keys(record)) {
    if (!(STORAGE_KEYS as readonly string[]).includes(key)) {
      throwNamed(
        "OKM1060",
        key,
        STORAGE_KEYS,
        `${where} storage option ${key} is not supported. Accepted options: ${STORAGE_KEYS.join(", ")}.`,
      );
    }
  }
  const unlogged = readUnlogged(record.unlogged, where);
  const fillfactor = readFillfactor(record.fillfactor, where);
  const autovacuum = readAutovacuum(record.autovacuum, where);
  if (partitioned && (unlogged === true || fillfactor !== undefined || autovacuum !== undefined)) {
    refusePartitionedStorage(where, unlogged === true ? "unlogged" : "parameters");
  }
  if (unlogged !== true && fillfactor === undefined && autovacuum === undefined) return undefined;
  return {
    ...(unlogged === true ? { unlogged: true } : {}),
    ...(fillfactor !== undefined ? { fillfactor } : {}),
    ...(autovacuum !== undefined ? { autovacuum } : {}),
  };
}

/**
 * `unlogged` or an empty string, for the `CREATE` verb.
 *
 * @param storage - Catalog storage. Absent means a logged table
 * @returns `unlogged ` or `""`
 */
export function unloggedPrefix(storage: TableStorage | undefined): string {
  return storage?.unlogged === true ? "unlogged " : "";
}

/**
 * ` WITH (...)` for a new table, or `""` when the table has no reloptions.
 *
 * Keys are sorted. A logged table with no fillfactor and no autovacuum
 * returns `""`, so its `CREATE TABLE` text does not change.
 *
 * @param storage - Catalog storage
 * @returns The clause, including the leading space, or `""`
 */
export function storageWithClause(storage: TableStorage | undefined): string {
  const parts = reloptionParts(storage);
  return parts.length === 0 ? "" : ` with (${parts.join(", ")})`;
}

/**
 * One directed change of storage on a table that already exists.
 */
export type StorageStatement = {
  readonly sql: string;
  readonly kind: "set-reloptions" | "set-persistence";
};

/**
 * Statements that take `before` to `after`.
 *
 * Reloptions come first, so a rewrite uses the new fillfactor. A reset and a
 * set are separate statements. Persistence is its own statement. A
 * partitioned parent that would change storage is refused.
 *
 * @param qualified - Schema-qualified, quoted table name
 * @param before - Storage the database has now
 * @param after - Storage the catalog wants
 * @param partitioned - True when either side is a partitioned parent
 * @param where - Table name used when the parent is refused
 * @returns Steps in apply order. Empty when the two sides match
 */
export function storageStatements(
  qualified: string,
  before: TableStorage | undefined,
  after: TableStorage | undefined,
  partitioned: boolean,
  where: string,
): readonly StorageStatement[] {
  const reset = removedKeys(before, after);
  const set = changedPairs(before, after);
  const persistence = persistenceChange(before, after);
  if (reset.length === 0 && set.length === 0 && persistence === undefined) return [];
  if (partitioned) {
    refusePartitionedStorage(where, persistence !== undefined ? "unlogged" : "parameters");
  }
  const steps: StorageStatement[] = [];
  if (reset.length > 0) {
    steps.push({
      kind: "set-reloptions",
      sql: `${METADATA}\nalter table ${qualified} reset (${reset.map(sqlName).join(", ")})`,
    });
  }
  if (set.length > 0) {
    const pairs = set.map((pair) => `${sqlName(pair.name)}=${sqlToken(pair.value)}`);
    steps.push({
      kind: "set-reloptions",
      sql: `${METADATA}\nalter table ${qualified} set (${pairs.join(", ")})`,
    });
  }
  if (persistence !== undefined) {
    steps.push({
      kind: "set-persistence",
      sql: `alter table ${qualified} set ${persistence}`,
    });
  }
  return steps;
}

/**
 * Reads `pg_class.relpersistence` and `reloptions` into the catalog value.
 *
 * Parameters this option does not model (`parallel_workers`, toast keys, and
 * the rest) are ignored, so a table that only has those still matches a
 * catalog with no `storage`. Bool text (`on`, `off`, `true`, `false`) and
 * numeric text are rewritten to the same canonical form `compileTableStorage`
 * stores.
 *
 * @param persistence - `pg_class.relpersistence` (`p`, `u`, or `t`)
 * @param reloptions - `pg_class.reloptions`, as a driver returns it
 * @returns Catalog storage, or `undefined` when the table is logged and has no modeled parameter
 */
export function readTableStorage(
  persistence: string,
  reloptions: unknown,
): TableStorage | undefined {
  const unlogged = persistence === "u" ? true : undefined;
  const raw = reloptionMap(reloptions);
  let fillfactor: number | undefined;
  const autovacuum: Record<string, string> = {};
  const fill = raw.fillfactor;
  if (fill !== undefined && /^-?\d+$/.test(fill)) {
    const parsed = Number(fill);
    if (Number.isSafeInteger(parsed)) fillfactor = parsed;
  }
  for (const param of PARAMS) {
    const value = raw[param.sql];
    if (value === undefined) continue;
    const canonical = canonicalValue(param, value);
    if (canonical !== undefined) autovacuum[param.sql] = canonical;
  }
  const keys = Object.keys(autovacuum).sort();
  const stored: Record<string, string> = {};
  for (const key of keys) {
    const value = autovacuum[key];
    if (value !== undefined) stored[key] = value;
  }
  if (unlogged !== true && fillfactor === undefined && keys.length === 0) return undefined;
  return {
    ...(unlogged === true ? { unlogged: true } : {}),
    ...(fillfactor !== undefined ? { fillfactor } : {}),
    ...(keys.length > 0 ? { autovacuum: stored } : {}),
  };
}

/**
 * The `storage:` line `okm pull` writes, or `undefined` when there is nothing to write.
 *
 * @param storage - Catalog storage
 * @returns One option line, including the trailing comma
 */
export function storageOptionLine(storage: TableStorage | undefined): string | undefined {
  const literal = storageLiteral(storage);
  if (literal === undefined) return undefined;
  return `    storage: ${literal},`;
}

/**
 * Refuses storage on a partitioned parent.
 *
 * @param where - Table name used in the message
 * @param reason - Which part of the option the parent cannot carry
 */
export function refusePartitionedStorage(where: string, reason: "unlogged" | "parameters"): never {
  if (reason === "unlogged") {
    throw new OkmError(
      "OKM1932",
      `${where} is partitioned and unlogged. PostgreSQL 18 and 19 refuse an unlogged partitioned table, and PostgreSQL 15 to 17 do not change the parent's persistence on SET UNLOGGED. Leave unlogged off the parent. A partition can be unlogged.`,
      {
        kind: "invalid",
        fix: { summary: "Leave unlogged off the partitioned parent. Declare it on a partition." },
      },
    );
  }
  throw new OkmError(
    "OKM1932",
    `${where} is partitioned. PostgreSQL refuses fillfactor and autovacuum on a partitioned parent. Set them on a partition.`,
    {
      kind: "invalid",
      fix: { summary: "Set fillfactor and autovacuum on a partition, not on the parent." },
    },
  );
}

function readUnlogged(value: unknown, where: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") definition(`${where} storage.unlogged is not a boolean.`);
  return value;
}

function readFillfactor(value: unknown, where: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 10 || value > 100) {
    definition(`${where} storage.fillfactor must be an integer from 10 to 100.`);
  }
  return value;
}

function readAutovacuum(
  value: unknown,
  where: string,
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  const record = plain(value, `${where} storage.autovacuum`);
  const names = autovacuumOptionNames();
  const stored: Record<string, string> = {};
  for (const key of Object.keys(record).sort()) {
    const param = PARAMS.find((item) => item.camel === key);
    if (param === undefined) {
      throwNamed(
        "OKM1060",
        key,
        names,
        `${where} storage.autovacuum.${key} is not supported. Accepted options: ${names.join(", ")}.`,
      );
    }
    const raw = record[key];
    if (raw === undefined) continue;
    stored[param.sql] = readParam(param, raw, where);
  }
  return Object.keys(stored).length === 0 ? undefined : stored;
}

function readParam(param: Param, value: unknown, where: string): string {
  const at = `${where} storage.autovacuum.${param.camel}`;
  if (param.kind === "bool") {
    if (typeof value !== "boolean") definition(`${at} is not a boolean.`);
    return value ? "true" : "false";
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    definition(`${at} is not a number.`);
  }
  if (param.kind === "int" && !Number.isInteger(value)) {
    definition(`${at} must be an integer from ${range(param)}.`);
  }
  if (
    param.min !== undefined &&
    param.max !== undefined &&
    (value < param.min || value > param.max)
  ) {
    definition(
      `${at} must be ${param.kind === "int" ? "an integer" : "a number"} from ${range(param)}.`,
    );
  }
  return param.kind === "int" ? String(value) : formatReal(value);
}

function range(param: Param): string {
  return `${String(param.min)} to ${String(param.max)}`;
}

function plain(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    definition(`${where} is not an object.`);
  }
  return value as Record<string, unknown>;
}

function optionMap(storage: TableStorage | undefined): Readonly<Record<string, string>> {
  const map: Record<string, string> = {};
  if (storage?.fillfactor !== undefined) map.fillfactor = String(storage.fillfactor);
  if (storage?.autovacuum !== undefined) {
    for (const key of Object.keys(storage.autovacuum).sort()) {
      const value = storage.autovacuum[key];
      if (value !== undefined) map[key] = value;
    }
  }
  return map;
}

function removedKeys(
  before: TableStorage | undefined,
  after: TableStorage | undefined,
): readonly string[] {
  const next = optionMap(after);
  return Object.keys(optionMap(before))
    .filter((key) => next[key] === undefined)
    .sort();
}

function changedPairs(
  before: TableStorage | undefined,
  after: TableStorage | undefined,
): readonly { readonly name: string; readonly value: string }[] {
  const previous = optionMap(before);
  const next = optionMap(after);
  return Object.keys(next)
    .filter((key) => previous[key] !== next[key])
    .sort()
    .map((key) => ({ name: key, value: next[key] ?? "" }));
}

function persistenceChange(
  before: TableStorage | undefined,
  after: TableStorage | undefined,
): "logged" | "unlogged" | undefined {
  const was = before?.unlogged === true;
  const now = after?.unlogged === true;
  if (was === now) return undefined;
  return now ? "unlogged" : "logged";
}

function reloptionParts(storage: TableStorage | undefined): readonly string[] {
  return Object.entries(optionMap(storage))
    .map(([name, value]) => `${sqlName(name)}=${sqlToken(value)}`)
    .sort();
}

function sqlName(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    definition(`Storage parameter ${name} cannot be written as SQL.`);
  }
  return name;
}

function sqlToken(value: string): string {
  if (value !== "true" && value !== "false" && !/^-?\d+(?:\.\d+)?$/.test(value)) {
    definition(`Storage value ${value} cannot be written as SQL.`);
  }
  return value;
}

function formatReal(value: number): string {
  const negative = value < 0;
  const [whole, fraction = ""] = Math.abs(value).toFixed(12).split(".");
  const trimmed = fraction.replace(/0+$/, "");
  const body = trimmed.length === 0 ? whole : `${whole}.${trimmed}`;
  return negative ? `-${body ?? "0"}` : (body ?? "0");
}

function canonicalValue(param: Param, raw: string): string | undefined {
  if (param.kind === "bool") {
    const folded = raw.toLowerCase();
    if (folded === "on" || folded === "true" || folded === "yes" || folded === "1") return "true";
    if (folded === "off" || folded === "false" || folded === "no" || folded === "0") return "false";
    return undefined;
  }
  if (param.kind === "int") {
    if (!/^-?\d+$/.test(raw)) return undefined;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) ? String(parsed) : undefined;
  }
  if (!/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? formatReal(parsed) : undefined;
}

function reloptionMap(value: unknown): Readonly<Record<string, string>> {
  const items = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : typeof value === "string"
      ? value
          .replace(/^\{|\}$/g, "")
          .split(",")
          .filter((item) => item.length > 0)
      : [];
  const storage: Record<string, string> = {};
  for (const item of items) {
    const eq = item.indexOf("=");
    if (eq <= 0) continue;
    storage[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return storage;
}

function storageLiteral(storage: TableStorage | undefined): string | undefined {
  if (storage === undefined) return undefined;
  const parts: string[] = [];
  if (storage.unlogged === true) parts.push("unlogged: true");
  if (storage.fillfactor !== undefined) parts.push(`fillfactor: ${String(storage.fillfactor)}`);
  const autovacuum = autovacuumLiteral(storage.autovacuum);
  if (autovacuum !== undefined) parts.push(`autovacuum: ${autovacuum}`);
  return parts.length === 0 ? undefined : `{ ${parts.join(", ")} }`;
}

function autovacuumLiteral(
  values: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (values === undefined) return undefined;
  const parts: string[] = [];
  for (const param of PARAMS) {
    const value = values[param.sql];
    if (value === undefined) continue;
    parts.push(`${param.camel}: ${jsLiteral(value)}`);
  }
  return parts.length === 0 ? undefined : `{ ${parts.join(", ")} }`;
}

function jsLiteral(value: string): string {
  if (value === "true" || value === "false") return value;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return value;
  return JSON.stringify(value);
}
