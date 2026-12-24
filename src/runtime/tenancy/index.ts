/**
 * Column tenancy (`okmodel/tenancy`).
 *
 * Importing this module is what puts tenancy on a schema. `schema()` calls
 * `rewrite` once and then compiles ordinary columns, uniques, and foreign keys.
 * The predicate and the client methods stay on this object.
 */

import { assertIdentifier } from "../../contracts/catalog/identifier.js";
import { closedKeys } from "../../contracts/option.js";
import { OkmError } from "../../contracts/error.js";
import { refuseHatch, refuseTenant } from "./refuse.js";
import { ColumnBuilder, retarget, type ReferenceModifier } from "../../dialects/pg/column.js";
import { assertTenantKeyType, tenantKey, tenantWire, type TenantKeyType } from "./key-type.js";
import { definition, refuseGlobalTenantIndexes } from "../../dialects/pg/misuse.js";
import type { Names } from "../../dialects/pg/casing.js";
import type { AnyTable } from "../../dialects/pg/table.js";
import type { TableRewriteContext } from "./context.js";
import { markPathEndpoint } from "../../dialects/pg/path-endpoint.js";
import { markLogicalUnique } from "../../dialects/pg/tenancy.js";
import type {
  ColumnTenancy,
  TenancyClient,
  TenancyRule,
  TenancyText,
  TenantCall,
} from "../../dialects/pg/tenancy.js";
import { quote } from "../plan.js";
import { readIndexPolicy, shapeTenantIndexes } from "./index-shape.js";

export type { ColumnTenancy };

type Kind = "tenant" | "global" | "path";

type TableOptions = {
  readonly tenancy?: unknown;
  readonly unique?: Readonly<Record<string, readonly string[]>>;
  readonly primaryKey?: readonly string[];
  readonly tenantIndexes?: boolean;
  readonly unscoped?: false;
  readonly indexes?: (columns: Readonly<Record<string, { readonly name: string }>>) => readonly {
    readonly columns: readonly string[];
    readonly expression?: string;
    readonly tenantGlobal?: string;
    readonly tenantScoped?: boolean;
  }[];
};

/**
 * Opts a table out of column tenancy.
 *
 * The reason is stored on the table and shown by `inspect()`.
 *
 * @param reason - Why this table is shared across tenants
 * @returns The marker `table({ tenancy })` stores
 */
export function global(reason: string): {
  readonly kind: "global";
  readonly reason: string;
} {
  if (typeof reason !== "string" || reason.trim().length === 0) {
    definition("global() needs a reason.");
  }
  return { kind: "global", reason: reason.trim() };
}

/**
 * Column tenancy for `schema({ tenancy })`.
 *
 * Every table gains `key` unless it passes `global("reason")` or `via()`.
 * The key is a guarded uuid. Insert fills it from `for()`. Reads and writes
 * filter on it. A list of keys is `compositeTenancy()`.
 *
 * @typeParam Key - Field name of the tenant key
 * `indexes` defaults to true: every index on a tenant table leads with the
 * key. `false` keeps OKM1706 for an index that does not. A table's
 * `tenantIndexes` and an index `.global()` / `.scoped()` win over this.
 *
 * @param input - Field name, `uuid`, and whether indexes are prefixed
 * @returns The object `schema()` applies
 */
export function columnTenancy<const Key, const Type extends TenantKeyType>(input: {
  readonly key: Key extends readonly unknown[]
    ? "columnTenancy() takes one key. Use compositeTenancy()."
    : Key extends string
      ? Key
      : "columnTenancy() key must be a field name.";
  readonly type: Type;
  /** Prefix indexes with the tenant key. Omitted is true. */
  readonly indexes?: boolean;
}): ColumnTenancy & {
  readonly key: Key extends string ? Key : string;
  readonly type: Type;
} {
  if (input === undefined || typeof input !== "object") {
    definition("columnTenancy() needs { key, type }.");
  }
  closedKeys("columnTenancy()", input, ["key", "type", "indexes"]);
  if (typeof input.type !== "string") {
    definition("columnTenancy() type must be uuid, text, integer, or bigint.");
  }
  assertTenantKeyType(input.type, "columnTenancy()");
  if (typeof input.key !== "string" || input.key.length === 0) {
    definition("columnTenancy() key must be a field name.");
  }
  assertIdentifier(input.key, "tenancy key");
  const prefixIndexes = readIndexPolicy(input.indexes, "columnTenancy()");
  const key = input.key;
  const built = tenantKey(input.type);
  const column = built.column;
  const encode = built.encode;
  const stamp = built.stamp;
  const tenants = new Set<string>();
  const globals = new Map<string, string>();
  const exemptions = new Map<string, { name: string; reason: string }[]>();
  /** Tenant tables declared `unscoped: false`. */
  const closed = new Set<string>();
  const api: ColumnTenancy & { readonly key: string } = {
    key,
    type: input.type,
    strategy: "column",
    rewrite(tables, names) {
      tenants.clear();
      globals.clear();
      exemptions.clear();
      closed.clear();
      const next = rewriteTables(
        key,
        column,
        encode,
        api,
        tables,
        tenants,
        globals,
        exemptions,
        prefixIndexes,
        names,
      );
      for (const item of tables) {
        if ((item.options as TableOptions | undefined)?.unscoped !== false) continue;
        if (!tenants.has(item.name)) {
          definition(
            `Table ${item.name} sets unscoped: false, and the table is not a tenant table. Only a tenant table has an unscoped read to forbid.`,
          );
        }
        closed.add(item.name);
      }
      return next;
    },
    column: () => column,
    predicate(spec) {
      if (spec.scope !== undefined && "unscoped" in spec.scope && closed.has(spec.table)) {
        refuseHatch(
          `Table ${spec.table} is declared unscoped: false, so unscoped() cannot read or write it.`,
          "Use for({ ... }) to read this table as one tenant.",
          { hatch: "unscoped" },
          spec.table,
        );
      }
      return writePredicate(key, tenants, spec, encode);
    },
    guard(table, field, kind) {
      if (!tenants.has(table) || field !== key) return;
      refuseKey(kind, table, field);
    },
    stamp(table, rows, scope) {
      if (!tenants.has(table)) return;
      stampRows(key, table, rows, scope, stamp);
    },
    client(spec): TenancyClient {
      const names = spec.scoped ? spec.names : spec.names.filter((name) => !tenants.has(name));
      if (spec.scoped) return { names };
      return { names, ...bindClient(key, input.type, spec.open) };
    },
    rules(table, source, scope) {
      return tenancyRules(table, source, scope, tenants, globals, exemptions);
    },
    scopeView(name: string) {
      tenants.add(name);
    },
    hook(target, ctx) {
      if (
        ctx.tables === undefined ||
        ctx.names === undefined ||
        ctx.open === undefined ||
        ctx.scoped === undefined
      ) {
        return;
      }
      const view = api.client({
        names: ctx.names,
        scoped: ctx.scoped,
        open: ctx.open,
      });
      if (!ctx.scoped) {
        for (const name of ctx.names) {
          if (view.names.includes(name)) continue;
          delete ctx.tables[name];
          delete target[name];
        }
      }
      if (view.for !== undefined) target.for = view.for;
      if (view.unscoped !== undefined) target.unscoped = view.unscoped;
    },
    missing(table): never {
      refuseTenant("OKM1701", `Table ${table} is tenant-scoped. Call for({ ${key} }).`);
    },
  };
  // `adhoc()` reads this: a typed-in text never reaches `predicate`.
  Object.assign(api, { closed });
  return api as ColumnTenancy & {
    readonly key: Key extends string ? Key : string;
    readonly type: Type;
  };
}

function rewriteTables(
  key: string,
  column: object,
  encode: (value: string) => string,
  api: ColumnTenancy,
  tables: readonly AnyTable[],
  tenants: Set<string>,
  globals: Map<string, string>,
  exemptions: Map<string, { name: string; reason: string }[]>,
  prefixIndexes: boolean,
  names: Names,
): readonly AnyTable[] {
  const kind = new Map<string, Kind>();
  const swapped = new Map<string, AnyTable>();
  const extras = new Map<string, readonly string[]>();
  for (const item of tables) {
    const options = item.options as TableOptions | undefined;
    const mark = options?.tenancy;
    if (mark === undefined) {
      kind.set(item.name, "tenant");
      continue;
    }
    if (isGlobal(mark)) {
      kind.set(item.name, "global");
      globals.set(item.name, mark.reason);
      continue;
    }
    if (isRecord(mark) && typeof mark.rewrite === "function") {
      swapped.set(
        item.name,
        (mark.rewrite as (table: AnyTable, ctx: TableRewriteContext) => AnyTable)(item, {
          tables,
          keys: [key],
          encodes: [encode],
          api,
          extras,
          names,
        }),
      );
      kind.set(item.name, "path");
      continue;
    }
    definition(`Table ${item.name} tenancy must be global("reason") or via().`);
  }
  return tables.map((item) => {
    const next = swapped.get(item.name);
    if (next !== undefined) return next;
    if (kind.get(item.name) !== "tenant") {
      if (kind.get(item.name) === "global") {
        refuseGlobalTenantIndexes(item);
        refuseGlobalReference(item, kind);
      }
      return item;
    }
    return rewriteTenant(
      key,
      column,
      item,
      tables,
      kind,
      tenants,
      exemptions,
      extras,
      prefixIndexes,
    );
  });
}

function refuseGlobalReference(item: AnyTable, kind: ReadonlyMap<string, Kind>): void {
  for (const [field, builder] of Object.entries(item.columns)) {
    if (!(builder instanceof ColumnBuilder)) continue;
    const reference = builder.state.references;
    if (reference !== undefined && kind.get(reference.table) === "tenant") {
      refuseTenant(
        "OKM1705",
        `Table ${item.name}.${field} is global and references tenant table ${reference.table}. Drop the reference, or make ${item.name} a tenant table.`,
      );
    }
  }
}

function rewriteTenant(
  key: string,
  column: object,
  item: AnyTable,
  tables: readonly AnyTable[],
  kind: ReadonlyMap<string, Kind>,
  tenants: Set<string>,
  exemptions: Map<string, { name: string; reason: string }[]>,
  extras: ReadonlyMap<string, readonly string[]>,
  prefixIndexes: boolean,
): AnyTable {
  if (Object.hasOwn(item.columns, key)) {
    throw new OkmError(
      "OKM1012",
      `Table ${item.name} already declares ${key}, which tenancy adds. Rename the field or drop it from the table.`,
    );
  }
  const options = item.options as TableOptions | undefined;
  const columns: Record<string, object> = {};
  const unique: Record<string, readonly string[]> = {};
  const named = options?.unique;
  if (named !== undefined) {
    for (const [name, fields] of Object.entries(named)) {
      unique[name] = fields.includes(key) ? fields : [key, ...fields];
    }
  }
  const notes: { name: string; reason: string }[] = [];
  for (const [field, builder] of Object.entries(item.columns)) {
    if (!(builder instanceof ColumnBuilder)) {
      columns[field] = builder;
      continue;
    }
    const patch: {
      dropUnique?: boolean;
      dropPrimary?: boolean;
      references?: ReferenceModifier;
    } = {};
    if (builder.state.primaryKey === true) patch.dropPrimary = true;
    const flag = builder.state.unique;
    if (flag !== undefined) {
      if (flag.global === true) {
        const reason = flag.reason?.trim() ?? "";
        if (reason.length === 0) {
          definition(`Unique ${item.name}.${field} sets global and needs a reason.`);
        }
        notes.push({ name: field, reason });
      } else {
        patch.dropUnique = true;
        const widened = [key, field];
        unique[field] = widened;
        markLogicalUnique(unique, field);
      }
    }
    const reference = builder.state.references;
    if (reference !== undefined) {
      const widened = widenReference(key, item.name, field, reference, tables, kind);
      if (widened !== undefined) patch.references = widened;
    }
    const changed =
      patch.dropUnique === true || patch.dropPrimary === true || patch.references !== undefined;
    columns[field] = changed ? retarget(builder, patch) : builder;
  }
  const primary = primaryFields(item);
  const primaryKey = primary.length > 0 && !primary.includes(key) ? [...primary, key] : undefined;
  const noted = extras.get(item.name);
  if (noted !== undefined && noted.length > 0) {
    const named = noted.join("_");
    if (unique[named] === undefined) {
      unique[named] = noted;
      markLogicalUnique(unique, named);
    }
  }
  columns[key] = column;
  tenants.add(item.name);
  if (notes.length > 0) exemptions.set(item.name, notes);
  const indexes = shapeTenantIndexes([key], item.name, options?.indexes, {
    indexes: prefixIndexes,
    tenantIndexes: options?.tenantIndexes,
  });
  const rewritten = {
    ...item,
    columns,
    options: {
      ...options,
      ...(primaryKey !== undefined ? { primaryKey } : {}),
      ...(Object.keys(unique).length > 0 ? { unique } : {}),
      ...(indexes !== undefined ? { indexes } : {}),
      tenantKeys: [key],
    },
  };
  return noted !== undefined && noted.length > 0 ? markPathEndpoint(rewritten) : rewritten;
}

function tenantClear(reference: ReferenceModifier, keys: readonly string[]): string | undefined {
  const action = reference.onDelete;
  const listed = reference.onDeleteColumns;
  if (action === "set null" || action === "set default") {
    if (listed !== undefined && listed.length > 0) {
      return listed.some((name) => keys.includes(name)) ? action : undefined;
    }
    return action;
  }
  if (action !== null && typeof action === "object" && "action" in action) {
    const columns = action.columns;
    if (
      (action.action === "set null" || action.action === "set default") &&
      columns.some((name) => keys.includes(name))
    ) {
      return action.action;
    }
  }
  if (reference.onUpdate === "set null" || reference.onUpdate === "set default") {
    return reference.onUpdate;
  }
  return undefined;
}

function widenReference(
  key: string,
  table: string,
  field: string,
  reference: ReferenceModifier,
  tables: readonly AnyTable[],
  kind: ReadonlyMap<string, Kind>,
): ReferenceModifier | undefined {
  const targetKind = kind.get(reference.table);
  if (targetKind !== "tenant") return undefined;
  const action = tenantClear(reference, [key]);
  if (action !== undefined) {
    definition(
      `Foreign key ${table}.${field} includes ${key}, so ${action} cannot clear it. Accepted actions: cascade, restrict, no action.`,
    );
  }
  const target = tables.find((item) => item.name === reference.table);
  const remote = reference.columns ?? (target === undefined ? undefined : primaryFields(target));
  if (remote === undefined || remote.length === 0) return undefined;
  if (remote.includes(key)) {
    if (reference.along?.includes(key)) return undefined;
    return { ...reference, along: [...(reference.along ?? []), key] };
  }
  return {
    ...reference,
    columns: [...remote, key],
    along: [...(reference.along ?? []), key],
  };
}

function primaryFields(item: AnyTable): string[] {
  const listed = (item.options as TableOptions | undefined)?.primaryKey;
  if (listed !== undefined && listed.length > 0) return [...listed];
  const fields: string[] = [];
  for (const [field, builder] of Object.entries(item.columns)) {
    if (builder instanceof ColumnBuilder && builder.state.primaryKey === true) fields.push(field);
  }
  return fields;
}

function writePredicate(
  key: string,
  tenants: ReadonlySet<string>,
  input: {
    readonly table: string;
    readonly fieldSql: (field: string) => string | undefined;
    readonly alias: string;
    readonly appended: boolean;
    readonly scope: TenantCall | undefined;
    readonly sink: TenancyText;
  },
  encode: (wire: string) => string,
): boolean {
  if (!tenants.has(input.table)) return false;
  const scope = input.scope;
  if (scope === undefined) {
    refuseTenant("OKM1701", `Table ${input.table} is tenant-scoped. Call for({ ${key} }).`);
  }
  if ("unscoped" in scope) {
    input.sink.mark("unscoped|");
    return false;
  }
  const sql = input.fieldSql(key);
  if (sql === undefined) {
    refuseTenant("OKM1701", `Table ${input.table} is missing its tenant key ${key}.`);
  }
  input.sink.text(input.appended ? " and " : " where ");
  input.sink.text(input.alias);
  input.sink.text(".");
  input.sink.text(quote(sql));
  input.sink.text(" = ");
  input.sink.param(encode(scope.value));
  input.sink.mark("tenant|");
  return true;
}

function refuseKey(kind: "where" | "insert" | "update", table: string, field: string): never {
  if (kind === "insert") {
    throw new OkmError(
      "OKM1190",
      `Field ${table}.${field} is the tenant key. The scope sets it. Input cannot.`,
    );
  }
  if (kind === "update") {
    refuseTenant(
      "OKM1704",
      `Field ${table}.${field} is the tenant key. An update cannot change it.`,
    );
  }
  refuseTenant("OKM1704", `Field ${table}.${field} is the tenant key. A filter cannot set it.`);
}

function stampRows(
  key: string,
  table: string,
  rows: Record<string, unknown>[],
  scope: TenantCall | undefined,
  stamp: (wire: string) => string | number,
): void {
  if (scope === undefined || "unscoped" in scope) {
    refuseTenant(
      "OKM1701",
      `insert on ${table} has no tenant. Call for({ ${key} }) so the scope can set it.`,
    );
  }
  const value = stamp(scope.value);
  for (const row of rows) row[key] = value;
}

function bindClient(
  key: string,
  type: TenantKeyType,
  openScope: (scope: TenantCall) => unknown,
): { for: (input: unknown) => unknown; unscoped: (reason: string) => unknown } {
  const expect = type === "integer" ? "an integer" : type === "bigint" ? "a bigint" : `a ${type}`;
  return {
    for: (input: unknown) => {
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        refuseTenant("OKM1701", `for() needs { ${key} }.`);
      }
      const record = input as Record<string, unknown>;
      const value = tenantWire(type, record[key], `for() needs { ${key} } as ${expect}.`);
      for (const name of Object.keys(record)) {
        if (name !== key) {
          refuseTenant("OKM1701", `for() accepts ${key}. ${name} is not the tenant key.`);
        }
      }
      return openScope({ value });
    },
    unscoped: (reason: string) => {
      if (typeof reason !== "string" || reason.trim().length === 0) {
        refuseTenant("OKM1701", "unscoped() needs a reason.");
      }
      return openScope({ unscoped: reason.trim() });
    },
  };
}

function tenancyRules(
  table: string,
  source: string | undefined,
  scope: TenantCall | undefined,
  tenants: ReadonlySet<string>,
  globals: ReadonlyMap<string, string>,
  exemptions: ReadonlyMap<string, readonly { readonly name: string; readonly reason: string }[]>,
): readonly TenancyRule[] {
  const rules: TenancyRule[] = [];
  const reason = globals.get(table);
  if (reason !== undefined) {
    rules.push({
      rule: "tenancy",
      contribution: `global ${reason}`,
      provenance: "catalog",
      ...(source !== undefined ? { source } : {}),
    });
  }
  const notes = exemptions.get(table);
  if (notes !== undefined) {
    for (const item of notes) {
      rules.push({
        rule: "tenancy",
        contribution: `unique ${item.name} global ${item.reason}`,
        provenance: "catalog",
        ...(source !== undefined ? { source } : {}),
      });
    }
  }
  if (tenants.has(table) && scope !== undefined && "value" in scope) {
    rules.push({
      rule: "tenancy",
      contribution: "scoped",
      provenance: "planner",
    });
  }
  if (scope !== undefined && "unscoped" in scope) {
    rules.push({
      rule: "tenancy",
      contribution: `unscoped ${scope.unscoped}`,
      provenance: "caller",
    });
  }
  return rules;
}

function isGlobal(value: unknown): value is { readonly kind: "global"; readonly reason: string } {
  return isRecord(value) && value.kind === "global" && typeof value.reason === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export { compositeTenancy } from "./composite.js";
export { via } from "./via.js";
export { RlsRoleError, rlsTenancy, type RlsRoleReason } from "./rls.js";
