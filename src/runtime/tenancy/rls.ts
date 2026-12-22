/**
 * Row-level security tenancy (`rlsTenancy()`).
 *
 * The column predicate stays on every statement. Policies are the backstop.
 * A column-only import does not load this file.
 */

import { OkmError } from "../../contracts/error.js";
import { closedKeys } from "../../contracts/option.js";
import type { DriverPool } from "../../contracts/driver.js";
import type {
  CatalogObject,
  ObjectRef,
  Provenance,
  TriggerCall,
} from "../../contracts/catalog/types.js";
import {
  bareGetterCalls,
  policyObject,
  TENANT_GETTER,
  tenantPolicyExpression,
  UNSCOPED_GETTER,
  unscopedPolicyExpression,
  type PolicyMode,
} from "../../contracts/catalog/policy.js";
import { staticNamespace } from "../../contracts/catalog/identity.js";
import { markCallWhen } from "../../dialects/pg/fn/call-mark.js";
import { setting, type Expr } from "../../dialects/pg/expr/index.js";
import type { AnyTable } from "../../dialects/pg/table.js";
import type { Names } from "../../dialects/pg/casing.js";
import { quoteLiteral } from "../../dialects/pg/quote.js";
import type { ColumnTenancy } from "../../dialects/pg/tenancy.js";
import type { SchemaHookCtx } from "../../dialects/pg/model.js";
import { commitAndClear } from "../commit-clear.js";
import type { Signer } from "../session/signed.js";
import {
  assertSessionKeys,
  keyTableRef,
  SESSION_KEY_COLUMNS,
  sessionKeyFacts,
  sessionKeyJoin,
} from "../session/key-guard.js";
import { columnTenancy } from "./index.js";
import { assertTenantKeyType, type TenantKeyType } from "./key-type.js";
import { readIndexPolicy } from "./index-shape.js";
import {
  innerPool,
  isWrapped,
  wrapPool,
  type RoutedPool,
  type Setting,
  type Tenant,
} from "./scope-pool.js";

/** Why {@link RlsRoleError} refused the role. */
export type RlsRoleReason = "owner" | "superuser" | "bypassrls";

const ROLE_MESSAGE: Readonly<Record<RlsRoleReason, string>> = {
  owner:
    "The connected role owns the tenant tables, so it can turn row-level security off or change the policies. FORCE ROW LEVEL SECURITY applies the policies to an owner, and the owner can still undo it.",
  superuser: "The connected role is a superuser, so row-level security would not apply.",
  bypassrls: "The connected role has BYPASSRLS, so row-level security would not apply.",
};

const ROLE_FIX =
  "Connect as a role that is not the table owner, a superuser, or BYPASSRLS. Grant that role the table privileges it needs and keep the owner for migrations.";

/**
 * OKM1707. The role would not be subject to the policies.
 *
 * `reason` says which check failed. Superuser wins over `BYPASSRLS`, which
 * wins over table owner.
 */
export class RlsRoleError extends OkmError {
  readonly reason: RlsRoleReason;

  /**
   * @param reason - Which privilege bypassed row-level security
   * @param endpoint - Endpoint that answered the check. The message names it
   */
  constructor(reason: RlsRoleReason, endpoint?: string) {
    const named =
      endpoint === undefined
        ? ROLE_MESSAGE[reason]
        : `${ROLE_MESSAGE[reason]} Endpoint ${endpoint}.`;
    super("OKM1707", named, {
      fix: { summary: ROLE_FIX },
    });
    this.name = "OkmError";
    this.reason = reason;
  }
}

const TRAIT = "okm.rls";

type Model = Readonly<
  Record<
    string,
    {
      readonly sql: string;
      readonly ref: string;
      readonly primary: readonly unknown[];
      readonly columns: readonly {
        readonly field: string;
        readonly sql: string;
        readonly dataType?: string;
      }[];
    }
  >
>;

/** One tenant table the policy check compares with the catalog. */
type TenantGuard = {
  readonly name: string;
  /** `"ns"."name"`, which `to_regclass` resolves without the search path. */
  readonly ref: string;
  readonly column: string;
  readonly dataType: string;
  /** How the generated policies read the tenant. */
  readonly mode: PolicyMode;
  /** The table is `unscoped: false`: its `_unscoped_select` policy is absent. */
  readonly closed: boolean;
};

/** One endpoint the router can hand a scoped statement. */
type GuardEndpoint = {
  readonly name: string;
  readonly generation: number;
  readonly pool: DriverPool;
};

type HookSession = {
  pool: DriverPool;
  readonly scope?: Tenant;
  readonly settings?: readonly Setting[];
  readonly role?: string;
  readonly tx?: unknown;
  readonly signer?: Signer;
  /** The catalog namespace of the connected client. */
  readonly ns: string;
  readonly schema: { readonly model: Model };
};

const guardChecks = new WeakMap<object, Map<number, Promise<void>>>();

/** Set by `tx()` on the pool of its connection. The value is the pool under that connection. */
const UNDER_TX = Symbol.for("okmodel.tx.under");

/**
 * The pool one client's check is cached on.
 *
 * Under a scope wrapper, and under a transaction's connection, so every
 * `tx()`, tenant, and statement of one client shares one result.
 */
function checkedPool(pool: DriverPool): DriverPool {
  return (pool as { [UNDER_TX]?: DriverPool })[UNDER_TX] ?? innerPool(pool);
}

function openColumn(
  key: string,
  type: "uuid" | "text" | "integer" | "bigint",
  indexes: boolean | undefined,
): ColumnTenancy {
  return columnTenancy({
    key,
    type,
    ...(indexes !== undefined ? { indexes } : {}),
  });
}

/**
 * Row-level security for `schema({ tenancy })`.
 *
 * One uuid key. The column predicate matches `columnTenancy`. Policies,
 * `set_config`, and the role check load with this import. Combining it with
 * `via()` or `compositeTenancy()` is a definition error.
 *
 * @typeParam Key - Field name of the tenant key
 * `indexes` is the same flag as `columnTenancy`: omitted prefixes tenant
 * indexes with the key.
 *
 * @param input - Field name, `uuid`, and whether indexes are prefixed
 * @returns The object `schema()` applies
 */
export function rlsTenancy<const Key, const Type extends TenantKeyType>(input: {
  readonly key: Key extends readonly unknown[]
    ? "rlsTenancy() takes one key. Combining it with compositeTenancy or via() is not supported yet."
    : Key extends string
      ? Key
      : "rlsTenancy() key must be a field name.";
  readonly type: Type;
  /** Prefix indexes with the tenant key. Omitted is true. */
  readonly indexes?: boolean;
}): RlsTenancy<Key, Type> {
  if (input === undefined || typeof input !== "object") {
    throw new OkmError("OKM1060", "rlsTenancy() needs { key, type }.", {
      fix: { summary: 'Pass rlsTenancy({ key: "tenantId", type: "uuid" }).' },
    });
  }
  closedKeys("rlsTenancy()", input, ["key", "type", "indexes"]);
  if (Array.isArray(input.key)) {
    throw new OkmError(
      "OKM1060",
      "rlsTenancy() takes one key. Combining it with compositeTenancy or via() is not supported yet.",
      {
        fix: {
          summary:
            "Use rlsTenancy() on its own, with one key. compositeTenancy() and via() are separate strategies.",
        },
      },
    );
  }
  if (typeof input.type !== "string") {
    throw new OkmError("OKM1060", "rlsTenancy() type must be uuid, text, integer, or bigint.", {
      fix: { summary: 'Pass rlsTenancy({ key: "tenantId", type: "uuid" }).' },
    });
  }
  assertTenantKeyType(input.type, "rlsTenancy()");
  const prefixIndexes = readIndexPolicy(input.indexes, "rlsTenancy()");
  const base = openColumn(input.key as string, input.type, prefixIndexes);
  const key = base.key;
  const state: RlsState = { mode: "plain", closed: new Set(), tenant: new Set() };
  const tenant = tenantHandle(input.type, state);

  const api: ColumnTenancy & { readonly tenant: Expr } = {
    ...base,
    tenant,
    strategy: "rls",
    rewrite(tables, names, signed) {
      refuseVia(tables);
      state.mode = signed === true ? "signed" : "plain";
      state.closed.clear();
      state.tenant.clear();
      const next = base.rewrite(tables, names);
      for (const item of tables) {
        if (!isTenantTable(item)) continue;
        state.tenant.add(item.name);
        if ((item.options as { readonly unscoped?: unknown } | undefined)?.unscoped === false) {
          state.closed.add(item.name);
        }
        attachTrait(item, key, state);
      }
      return next;
    },
    hook(target, ctx) {
      // A handle is built on first read, so the pool is armed by the client-level call.
      if (ctx.table !== undefined) return;
      const checker = arm(ctx, key, state);
      base.hook(target, ctx);
      if (checker !== undefined) target["~rls"] = checker;
    },
  };
  return api as unknown as RlsTenancy<Key, Type>;
}

/** What `rlsTenancy()` returns: column tenancy plus `tenant`, the expression its policies read. */
export type RlsTenancy<Key, Type extends TenantKeyType> = ColumnTenancy & {
  readonly key: Key extends string ? Key : string;
  readonly type: Type;
  /**
   * The tenant the generated policy compares the tenant key with.
   *
   * It prints the same getter the generated `{table}_tenant` policy uses: a call to
   * `okm_ctx_tenant()` under a signed session, and the wrapped `current_setting` otherwise.
   * Use it in a policy of a `global()` table that also holds a tenant's rows:
   * `or([{ tenantId: tenancy.tenant }, { tenantId: null }])`.
   */
  readonly tenant: Expr<
    Type extends "integer" ? number : Type extends "bigint" ? bigint : string,
    true,
    "stable"
  >;
};

/** What the schema told this tenancy: how its policies read the tenant, and which tables close `unscoped`. */
type RlsState = {
  mode: PolicyMode;
  readonly closed: Set<string>;
  /** Tenant tables, by name. A `global()` table that holds the key column is not one. */
  readonly tenant: Set<string>;
};

/**
 * The expression `tenancy.tenant` is.
 *
 * A plain schema prints it as the setting read. A signed schema marks it as a typed call to the
 * tenant getter, which the policy printer then prints as `(select "ns"."okm_ctx_tenant"())` and
 * links to the function. The schema decides after this exists, so the mark reads the state.
 */
function tenantHandle(type: TenantKeyType, state: RlsState): Expr {
  const handle = setting("app.tenant", type) as unknown as Expr;
  return markCallWhen(handle, () =>
    state.mode === "signed"
      ? {
          schema: "public",
          name: TENANT_GETTER,
          argTypes: [],
          args: [],
          select: true,
        }
      : undefined,
  );
}

function refuseVia(tables: readonly AnyTable[]): void {
  for (const item of tables) {
    const mark = (item.options as { readonly tenancy?: unknown } | undefined)?.tenancy;
    if (isRecord(mark) && typeof mark.rewrite === "function") {
      throw new OkmError(
        "OKM1060",
        `Table ${item.name} uses via() with rlsTenancy(). Combining them is not supported yet.`,
        {
          fix: {
            summary:
              "Use rlsTenancy() on its own, with one key. via() and compositeTenancy() are separate strategies.",
          },
        },
      );
    }
  }
}

function isTenantTable(item: AnyTable): boolean {
  const mark = (item.options as { readonly tenancy?: unknown } | undefined)?.tenancy;
  return mark === undefined;
}

function attachTrait(item: AnyTable, key: string, state: RlsState): void {
  const trait = policyTrait(item.name, key, state);
  const record = item as { options?: { traits?: unknown[] } };
  if (record.options === undefined) {
    Object.assign(item, { options: { traits: [trait] } });
    return;
  }
  const traits = record.options.traits;
  if (!Array.isArray(traits)) {
    record.options.traits = [trait];
    return;
  }
  if (traits.some((entry) => isRecord(entry) && entry.name === TRAIT)) return;
  traits.push(trait);
}

function policyTrait(
  tsName: string,
  key: string,
  state: RlsState,
): {
  readonly name: string;
  readonly fields: Readonly<Record<string, never>>;
  apply(): void;
  contribute(peers: unknown, built: unknown, names: Names): readonly CatalogObject[];
} {
  return {
    name: TRAIT,
    fields: {},
    apply() {
      return undefined;
    },
    contribute(_peers, built, names) {
      if (!Array.isArray(built)) return [];
      const objects = built as readonly CatalogObject[];
      const parent = objects.find(
        (object): object is CatalogObject & { readonly kind: "table" } =>
          object.kind === "table" && object.provenance.name === tsName,
      );
      if (parent === undefined || parent.kind !== "table") return [];
      const ref: ObjectRef = {
        namespace: parent.identity.namespace,
        name: parent.identity.name,
      };
      if (
        objects.some(
          (object) => object.kind === "policy" && object.identity.parent.name === ref.name,
        )
      ) {
        return [];
      }
      const column = objects.find(
        (object) =>
          object.kind === "column" &&
          object.identity.parent.name === ref.name &&
          object.identity.name === names.name(key),
      );
      if (column === undefined || column.kind !== "column") {
        throw new OkmError(
          "OKM1020",
          `Table ${tsName} is missing the ${key} column row-level security needs.`,
        );
      }
      const provenance: Provenance = { origin: "trait", name: "rls" };
      const mode = state.mode;
      const expression = tenantPolicyExpression(
        column.identity.name,
        column.definition.dataType,
        mode,
      );
      const calling = (name: string): { readonly calls?: readonly TriggerCall[] } =>
        mode === "signed"
          ? { calls: [{ namespace: staticNamespace("public"), name, argTypes: [] }] }
          : {};
      const policies = [
        policyObject({
          parent: ref,
          name: `${ref.name}_tenant`,
          command: "all",
          expression,
          force: true,
          provenance,
          ...calling(TENANT_GETTER),
        }),
      ];
      if (!state.closed.has(tsName)) {
        policies.push(
          policyObject({
            parent: ref,
            name: `${ref.name}_unscoped_select`,
            command: "select",
            expression: unscopedPolicyExpression(mode),
            force: true,
            provenance,
            ...calling(UNSCOPED_GETTER),
          }),
        );
      }
      return policies;
    },
  };
}

function arm(ctx: SchemaHookCtx, key: string, state: RlsState): (() => Promise<void>) | undefined {
  const session = ctx.session;
  if (!isSession(session)) return undefined;
  const raw = checkedPool(session.pool);
  const tables = tenantTables(session.schema.model, key, state);
  // A signed schema also checks the key table, which placement puts in the catalog namespace.
  const keys = state.mode === "signed" ? keyTableRef(session.ns) : undefined;
  const check = (): Promise<void> => checkEndpoint(raw, "primary", 0, tables, session.role, keys);
  const verify = (pool: DriverPool): Promise<void> =>
    (raw as RoutedPool).okmGuardInstalled === true
      ? Promise.resolve()
      : checkEndpoint(pool, "primary", 0, tables, session.role, keys);
  // `tx()` calls this before it reserves a connection. A role makes the check open a transaction of its
  // own, so it must not first run on the connection `tx()` holds, where one connection may be all there is.
  if (session.role !== undefined) {
    Object.defineProperty(raw, "okmEnsure", {
      value: () => verify(raw),
      configurable: true,
    });
  }
  if (session.scope === undefined || isWrapped(session.pool)) return check;
  const inner = session.pool;
  installGuard(raw, tables, session.role, keys);
  session.pool = wrapPool(
    inner,
    session.scope,
    session.settings,
    session.tx !== undefined,
    () => verify(inner),
    session.role,
    session.signer,
  );
  return check;
}

function isSession(value: object | undefined): value is HookSession {
  if (value === undefined) return false;
  const pool = (value as { pool?: unknown }).pool;
  return typeof pool === "object" && pool !== null && "execute" in pool;
}

function tenantTables(model: Model, key: string, state: RlsState): readonly TenantGuard[] {
  const tables: TenantGuard[] = [];
  for (const [tsName, table] of Object.entries(model)) {
    if (table.primary.length === 0 || !state.tenant.has(tsName)) continue;
    const column = table.columns.find((item) => item.field === key);
    if (column?.dataType === undefined) continue;
    tables.push({
      name: table.sql,
      ref: table.ref,
      column: column.sql,
      dataType: column.dataType,
      mode: state.mode,
      closed: state.closed.has(tsName),
    });
  }
  return tables;
}

/**
 * Attaches the role and policy check to each endpoint the router can use.
 *
 * A pool without `okmEndpoints` is one connection. Its wrapper checks that
 * pool. The router calls the guard before the statement, on the endpoint it
 * chose, so a replica is not cleared by a check that ran on the primary.
 */
function installGuard(
  inner: DriverPool,
  tables: readonly TenantGuard[],
  role?: string,
  keys?: string,
): void {
  const routed = inner as RoutedPool;
  if (routed.okmEndpoints === undefined || routed.okmGuardInstalled === true) return;
  const guard = (endpoint: GuardEndpoint): Promise<void> =>
    checkEndpoint(endpoint.pool, endpoint.name, endpoint.generation, tables, role, keys);
  for (const endpoint of routed.okmEndpoints()) {
    (endpoint.pool as { okmGuard?: (endpoint: GuardEndpoint) => Promise<void> }).okmGuard = guard;
  }
  routed.okmGuardInstalled = true;
}

/**
 * Role and policy check for one endpoint, cached until that generation changes.
 *
 * The cache is on the client's own pool, so a `tx()` that hands out a fresh
 * connection facade does not run it again. A check with a `role` opens its own
 * transaction, so it runs on that client pool and never on the connection a
 * caller's transaction holds, where its `commit` would end the caller's
 * transaction. Without a role it is one plain statement and runs on `pool`.
 * A failed check is not cached. A healthy call pays this once per endpoint.
 */
function checkEndpoint(
  pool: DriverPool,
  endpoint: string,
  generation: number,
  tables: readonly TenantGuard[],
  role?: string,
  keys?: string,
): Promise<void> {
  const owner = checkedPool(pool);
  let generations = guardChecks.get(owner);
  if (generations === undefined) {
    generations = new Map();
    guardChecks.set(owner, generations);
  }
  const existing = generations.get(generation);
  if (existing !== undefined) return existing;
  const pending = verifyEndpoint(role === undefined ? pool : owner, endpoint, tables, role, keys);
  generations.set(generation, pending);
  void pending.catch(() => {
    if (generations.get(generation) === pending) generations.delete(generation);
  });
  return pending;
}

async function verifyEndpoint(
  pool: DriverPool,
  endpoint: string,
  tables: readonly TenantGuard[],
  role?: string,
  keys?: string,
): Promise<void> {
  const idents =
    tables.length === 0 ? "" : tables.map((table) => quoteLiteral(table.ref)).join(", ");
  const names = idents.length === 0 ? "" : `array[${idents}]::text[]`;
  const owns =
    names.length === 0
      ? "false"
      : `exists (
          select 1
          from unnest(${names}) as owned_name(relname)
          join pg_class owned on owned.oid = to_regclass(owned_name.relname)
          where owned.relkind in ('r', 'p')
            and owned.relowner = r.oid
        )`;
  const policies =
    names.length === 0
      ? ""
      : `, c.relname, c.relrowsecurity::text, c.relforcerowsecurity::text, p.polname, coalesce(pg_get_expr(p.polqual, p.polrelid), ''), coalesce(pg_get_expr(p.polwithcheck, p.polrelid), ''), p.polpermissive::text`;
  const join =
    names.length === 0
      ? ""
      : ` left join unnest(${names}) as listed(relname) on true left join pg_class c on c.oid = to_regclass(listed.relname) and c.relkind in ('r', 'p') left join pg_policy p on p.polrelid = c.oid`;
  // A signed schema also reads the key table facts, in the same statement. An unsigned one sends the same text as before.
  const keyColumns = keys === undefined ? "" : SESSION_KEY_COLUMNS;
  const keyJoin = keys === undefined ? "" : sessionKeyJoin(keys);
  const sql = `select r.rolsuper::text, r.rolbypassrls::text, (${owns})::text${policies}${keyColumns} from pg_roles r${join}${keyJoin} where r.rolname = current_user`;
  const result = await executeAsRole(pool, sql, role);
  const row = result.rows[0];
  if (row === undefined) {
    throw new OkmError(
      "OKM1707",
      `The connected role is not visible in pg_roles. Endpoint ${endpoint}.`,
      {
        fix: {
          summary:
            "Connect as a role that is not the table owner, a superuser, or BYPASSRLS. okm seed under rlsTenancy runs as the application role. The owner gets this error.",
        },
      },
    );
  }
  if (row[0] === "true") throw new RlsRoleError("superuser", endpoint);
  if (row[1] === "true") throw new RlsRoleError("bypassrls", endpoint);
  if (row[2] === "true") throw new RlsRoleError("owner", endpoint);
  if (keys !== undefined) {
    assertSessionKeys(sessionKeyFacts(row, names.length === 0 ? 3 : 10, keys), endpoint);
  }
  if (tables.length === 0) return;
  assertPolicyRows(result.rows, tables, endpoint);
}

type LivePolicy = {
  readonly using: string;
  readonly check: string;
  readonly permissive: boolean;
};

function assertPolicyRows(
  rows: readonly (readonly (string | null)[])[],
  tables: readonly TenantGuard[],
  endpoint: string,
): void {
  const live = new Map<
    string,
    { rowsecurity: string; force: string; policies: Map<string, LivePolicy> }
  >();
  for (const row of rows) {
    const name = row[3];
    if (name === undefined || name === null || name.length === 0) continue;
    let table = live.get(name);
    if (table === undefined) {
      table = {
        rowsecurity: row[4] ?? "",
        force: row[5] ?? "",
        policies: new Map(),
      };
      live.set(name, table);
    }
    const policy = row[6];
    if (policy === undefined || policy === null || policy.length === 0) continue;
    table.policies.set(policy, {
      using: row[7] ?? "",
      check: row[8] ?? "",
      permissive: row[9] !== "false",
    });
  }
  for (const table of tables) {
    const found = live.get(table.name);
    if (found === undefined || found.rowsecurity !== "true") {
      policyError(table.name, "is missing forced row-level security.", endpoint);
    }
    if (found.force !== "true") {
      policyError(table.name, "does not force row-level security.", endpoint);
    }
    // A server prints a getter call with or without its schema, by the search path of the connection.
    const tenant = bareGetterCalls(
      tenantPolicyExpression(table.column, table.dataType, table.mode),
    );
    const unscoped = bareGetterCalls(unscopedPolicyExpression(table.mode));
    const tenantPolicy = found.policies.get(`${table.name}_tenant`);
    const unscopedPolicy = found.policies.get(`${table.name}_unscoped_select`);
    if (
      tenantPolicy === undefined ||
      bareGetterCalls(tenantPolicy.using) !== tenant ||
      bareGetterCalls(tenantPolicy.check) !== tenant
    ) {
      policyError(
        table.name,
        `policy ${table.name}_tenant does not match the tenant predicate.`,
        endpoint,
      );
    }
    if (table.closed) {
      if (unscopedPolicy !== undefined) {
        policyError(
          table.name,
          `has policy ${table.name}_unscoped_select, and the table is declared unscoped: false.`,
          endpoint,
        );
      }
    } else if (
      unscopedPolicy === undefined ||
      bareGetterCalls(unscopedPolicy.using) !== unscoped ||
      unscopedPolicy.check !== ""
    ) {
      policyError(
        table.name,
        `policy ${table.name}_unscoped_select does not match the unscoped predicate.`,
        endpoint,
      );
    }
    if (found.policies.size !== (table.closed ? 1 : 2)) {
      for (const [name, policy] of found.policies) {
        if (name === `${table.name}_tenant` || name === `${table.name}_unscoped_select`) continue;
        if (policy.permissive) {
          policyError(
            table.name,
            "has a permissive policy besides the tenant policy. An extra policy on a tenant table must be restrictive.",
            endpoint,
          );
        }
      }
    }
  }
}

async function executeAsRole(
  pool: DriverPool,
  sql: string,
  role: string | undefined,
): Promise<{ readonly rows: readonly (readonly (string | null)[])[] }> {
  if (role === undefined) return pool.execute(sql);
  if (pool.reserve !== undefined) {
    const conn = await pool.reserve();
    try {
      await conn.execute("begin");
      await conn.execute("select set_config('role', $1, true)", [role]);
      const result = await conn.execute(sql);
      await commitAndClear(conn);
      return result;
    } catch (error) {
      await conn.execute("rollback").catch(() => undefined);
      throw mapRoleRefusal(role, error);
    } finally {
      await conn.release();
    }
  }
  try {
    const results = await pool.batch([
      { text: "begin" },
      { text: "select set_config('role', $1, true)", params: [role] },
      { text: sql },
      { text: "commit" },
    ]);
    return results[2] ?? { rows: [] };
  } catch (error) {
    throw mapRoleRefusal(role, error);
  }
}

function mapRoleRefusal(role: string, error: unknown): unknown {
  if (typeof error === "object" && error !== null) {
    const record = error as {
      code?: unknown;
      sqlstate?: unknown;
      message?: unknown;
    };
    const message = typeof record.message === "string" ? record.message.toLowerCase() : "";
    const privilege =
      record.code === "42501" || record.sqlstate === "42501" || message.includes("42501");
    if (privilege && message.includes("set role")) {
      return new OkmError("OKM1923", `SET ROLE ${role} was refused.`, {
        kind: "forbidden",
        fix: {
          summary: "Grant the login role membership in that role before using it.",
        },
      });
    }
  }
  return error;
}

function policyError(table: string, detail: string, endpoint: string): never {
  throw new OkmError("OKM1708", `Table ${table} ${detail} Endpoint ${endpoint}.`, {
    table,
    fix: {
      summary: "Restore the policies okm generate emits for this rls schema.",
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
