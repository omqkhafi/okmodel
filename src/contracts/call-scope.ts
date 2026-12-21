/**
 * The scope a call guard sees (`decision:a-guarded-call-carries-its-scope`).
 *
 * Built when the guard runs, from the session the lane or the listen slot
 * already holds. Every raw form also passes the reason `trusted()` stored.
 * `guarded()` and typed raw load this module. Class raw and `countOnly` load it
 * only when a guard is installed, because the lane shares a chunk with `schema()`.
 */

/** What `for()`, `unscoped()`, and `trusted()` left on one call. The object is frozen. */
type GuardScope = {
  /** What `for()` was given. A composite tenant is that composite value. */
  tenant?: unknown;
  /** The trimmed reason from `unscoped()`. */
  unscoped?: string;
  /** The reason `trusted()` stored. Present on every raw form that went through it. */
  trusted?: string;
};

type HeldScope = {
  readonly value?: unknown;
  readonly values?: unknown;
  readonly unscoped?: unknown;
};

type Held = {
  readonly scope?: HeldScope;
  readonly schema?: {
    readonly tenancy?: {
      readonly key?: unknown;
      readonly keys?: unknown;
      readonly type?: unknown;
    };
  };
};

/**
 * Builds the frozen scope for one guarded call.
 *
 * Absent when the client is a root with no tenant, no unscoped reason, and no
 * trusted reason. A field is present only when it applies, so a `trusted()`
 * client over an `unscoped()` client has both and a root call has no `scope`.
 *
 * `tenant` is what `for()` was given. One key is `{ key: value }`. Composite
 * tenancy is the composite value, with every key. An `integer` key is a number.
 * A `bigint` key is the decimal string `for()` stores. The type on `Call`
 * is `unknown`: a guard is not tied to one schema, and a type parameter on
 * `use()` would grow the type cost.
 *
 * @param session - The call's session, or `undefined` when the wrap could not read one
 * @param trusted - The reason `trusted()` stored, for a raw call. Anything else is ignored
 * @returns The frozen scope, or `undefined` when none of the three fields apply
 */
export function callScope(session: object | undefined, trusted?: string): GuardScope | undefined {
  const trust = typeof trusted === "string" && trusted.length > 0 ? trusted : undefined;
  const held = isObject(session) ? (session as Held) : undefined;
  const unscoped = unscopedOf(held?.scope);
  const tenant = tenantOf(held);
  if (tenant === undefined && unscoped === undefined && trust === undefined) return undefined;
  const fields: GuardScope = {};
  if (tenant !== undefined) fields.tenant = tenant;
  if (unscoped !== undefined) fields.unscoped = unscoped;
  if (trust !== undefined) fields.trusted = trust;
  return Object.freeze(fields);
}

/**
 * Adds {@link callScope} to `call` when the session has one.
 *
 * The call is returned unchanged when the scope is absent, so a root call
 * stays `{ kind, method, table }` with no `scope` key.
 *
 * @param call - Kind, method, and table
 * @param session - The call's session
 * @param trusted - The reason `trusted()` stored, for a raw call
 * @returns `call`, plus `scope` when one applies
 */
export function withScope<C extends object>(
  call: C,
  session: object | undefined,
  trusted?: string,
): C {
  const scope = callScope(session, trusted);
  if (scope === undefined) return call;
  return { ...call, scope };
}

function unscopedOf(scope: HeldScope | undefined): string | undefined {
  const reason = scope?.unscoped;
  return typeof reason === "string" && reason.length > 0 ? reason : undefined;
}

function tenantOf(session: Held | undefined): unknown {
  const scope = session?.scope;
  if (scope === undefined || unscopedOf(scope) !== undefined) return undefined;
  const value = typeof scope.value === "string" ? scope.value : undefined;
  if (value === undefined) return undefined;
  const tenancy = session?.schema?.tenancy;
  const keys = stringList(tenancy?.keys);
  if (keys !== undefined && keys.length > 1) {
    const values = isRecord(scope.values) ? scope.values : {};
    const record: Record<string, unknown> = {};
    for (const key of keys) {
      const raw = values[key];
      const wire = typeof raw === "string" ? raw : key === keys[0] ? value : undefined;
      if (wire !== undefined) record[key] = decode(tenancy?.type, wire);
    }
    return Object.freeze(record);
  }
  const key = typeof tenancy?.key === "string" ? tenancy.key : keys?.[0];
  const decoded = decode(tenancy?.type, value);
  if (key === undefined) return decoded;
  return Object.freeze({ [key]: decoded });
}

function decode(type: unknown, wire: string): string | number {
  if (type === "integer" && /^-?\d+$/.test(wire)) return Number(wire);
  return wire;
}

function stringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const keys: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return undefined;
    keys.push(item);
  }
  return keys;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return isObject(value) && !Array.isArray(value);
}
