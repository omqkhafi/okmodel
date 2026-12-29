/**
 * Transaction-local session settings (`okmodel/session`).
 *
 * `sessionSettings()` declares the settings an application passes to the
 * database, such as `app.user_id`, for a row-level security policy or a
 * trigger to read. `connect({ session })` installs them and `db.with()` gives
 * the values. Each unit sets them in one `set_config(..., true)` statement
 * that is the first statement of its transaction. A transaction-mode pooler
 * cannot hand them to the next client. Not in the runtime entry.
 *
 * With `signed`, the statement carries one signed context instead. The database verifies it
 * before a policy reads it, so a role that can run SQL cannot set a setting a policy trusts.
 */

import { OkmError } from "../../contracts/error.js";
import { closedKeys, parseDuration, refuseValue, type Duration } from "../../contracts/option.js";
import type { DriverPool } from "../../contracts/driver.js";
import { call, setting, settingList, type Expr } from "../../dialects/pg/expr/index.js";
import { markCall } from "../../dialects/pg/fn/call-mark.js";
import type { SchemaHook } from "../../dialects/pg/model.js";
import type { SchemaSession, SessionContribution } from "../../dialects/pg/session-slot.js";
import type { RolesInput } from "../../dialects/pg/role/config.js";
import { readRoleResolver } from "./role-slot.js";
import { INNER, isWrapped, wrapPool, type Setting, type Tenant } from "../tenancy/scope-pool.js";
import { refuseHatch } from "../tenancy/refuse.js";
import { openReadOnly, type ReadOnly } from "./read-only.js";
import { contributeSigned, type GetterSpec } from "./signed-catalog.js";
import {
  createSigner,
  keyBytes,
  keyRows,
  type KeyRow,
  type Signer,
  type SignedConfig,
} from "./signed.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let readSqlModule: Promise<typeof import("./read-sql.js")> | undefined;
let writeSqlModule: Promise<typeof import("./write-sql.js")> | undefined;

/** Column types a setting can declare. The value is text on the wire. */
export type SettingType = "text" | "uuid" | "int" | "bool" | "text[]";

/** One declared setting. */
export type SettingDecl = {
  /** The Postgres setting name. It has a dot, like `app.user_id`. */
  readonly name: string;
  readonly type: SettingType;
  /** Every `db.with()` must give it, and a client with no `with()` refuses statements. */
  readonly required?: true;
};

/**
 * One setting of a signed session.
 *
 * It has no `name`: the names live inside the signed context, and the database reads a value
 * with the getter for its key.
 */
export type SignedSettingDecl = {
  readonly name?: never;
  readonly type: SettingType;
  /** Every `db.with()` must give it, and a client with no `with()` refuses statements. */
  readonly required?: true;
};

/** Declared settings by the key `db.with()` takes. */
export type SettingMap = Readonly<Record<string, SettingDecl>>;

/** Declared settings of a signed session, by the key `db.with()` takes. */
export type SignedSettingMap = Readonly<Record<string, SignedSettingDecl>>;

type AnySettingMap = Readonly<Record<string, SettingDecl | SignedSettingDecl>>;

type ValueOf<T extends SettingType> = T extends "text[]"
  ? readonly (string | null)[]
  : T extends "int"
    ? number
    : T extends "bool"
      ? boolean
      : string;

type HandleOf<T extends SettingType> = T extends "text[]"
  ? readonly (string | null)[]
  : T extends "int"
    ? number
    : T extends "bool"
      ? boolean
      : string;

/**
 * One handle per declared setting.
 *
 * A policy reads it as `(select nullif(current_setting('app.user_id', true), '')::uuid)`.
 * A list prints the cast outside the subselect.
 */
export type SessionHandles<M extends AnySettingMap> = {
  readonly [K in keyof M]: Expr<HandleOf<M[K]["type"]>, boolean, "stable">;
};

/**
 * Options for {@link sessionSettings}.
 *
 * `role` is a logical role key from `roles`, or a role name when `roles` is
 * omitted. The first statement of each unit is `set_config('role', name, true)`,
 * which is `SET LOCAL ROLE`.
 */
export type SessionOptions = {
  readonly role?: string;
  readonly roles?: RolesInput;
};

/**
 * The `signed` option.
 *
 * `keys` are secrets of 32 bytes or more, newest first. The first signs. The database accepts
 * every key that the last `okm migrate apply` listed. To add a key, put it at the front, apply,
 * then deploy. To drop one, once no running client signs with it, remove it, deploy, then apply.
 * `maxAge` is how far the signed time may be from the database's clock, in either
 * direction. It defaults to `"30s"`.
 */
export type SignedOptions = {
  readonly keys: readonly string[];
  readonly maxAge?: Duration;
};

/**
 * The `hatches` option: which kind of caller may use each escape hatch.
 *
 * `by` names the setting that says what kind of caller this is. A hatch that is not listed here is
 * not restricted. `unscoped` is the kinds that may call `unscoped()`. `trusted` is the kinds that
 * may call `trusted()` and `writeSql()`. A caller with another kind, with no kind, or the root client
 * gets OKM1703, and the raw runner checks again before it sends SQL.
 */
export type HatchOptions<M> = {
  readonly by: keyof M & string;
  readonly unscoped?: readonly string[];
  readonly trusted?: readonly string[];
};

/** Options of a session with `signed`. */
export type SignedSessionOptions<M> = SessionOptions & {
  readonly signed: SignedOptions;
  readonly hatches?: HatchOptions<M>;
};

/** Options of a session without `signed`. */
export type PlainSessionOptions<M> = SessionOptions & {
  readonly signed?: undefined;
  readonly hatches?: HatchOptions<M>;
};

type RequiredKey<M extends AnySettingMap> = {
  readonly [K in keyof M]: M[K] extends { readonly required: true } ? K : never;
}[keyof M];

/**
 * What `db.with()` takes: every required key, and the optional ones.
 *
 * @typeParam M - The map `sessionSettings()` was given
 */
export type SessionValues<M extends AnySettingMap> = {
  readonly [K in RequiredKey<M>]: ValueOf<M[K]["type"]>;
} & {
  readonly [K in Exclude<keyof M, RequiredKey<M>>]?: ValueOf<M[K]["type"]>;
};

/**
 * The value `sessionSettings()` returns and `connect({ session })` takes.
 *
 * @typeParam M - The declared settings
 */
export type SessionContext<M extends AnySettingMap = AnySettingMap> = SchemaSession & {
  /** Type-only. Reads the declaration. */
  readonly "~settings"?: M;
  /** The client hook `connect` installs. */
  readonly hook: SchemaHook;
  /** One expression per key, for a policy `using` or `check`. */
  readonly handles: SessionHandles<M>;
  /** SQL role name for `SET LOCAL ROLE`, when `role` was set. */
  readonly role?: string;
  /** The `signed` option after it was read. */
  readonly signed?: SignedConfig;
  /** Signs each unit's context. Present when `signed` was set. */
  readonly signer?: () => Signer;
  /** The key table rows `okm migrate apply` and `okm push` write. Present when `signed` was set. */
  readonly keys?: () => readonly KeyRow[];
};

type Entry = {
  readonly key: string;
  readonly name: string;
  readonly type: SettingType;
  readonly required: boolean;
};

type Pairs = readonly Setting[];

const TYPES: readonly string[] = ["text", "uuid", "int", "bool", "text[]"];
const NAME = /^[a-z_][a-z0-9_$]*(\.[a-z_][a-z0-9_$]*)+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OWN = ["app.tenant", "app.unscoped"];
/** Prefixes of settings PostgreSQL and its bundled extensions own. */
const BUILT_IN = [
  "plpgsql",
  "pltcl",
  "plperl",
  "pg_stat_statements",
  "auto_explain",
  "pg_trgm",
  "pg_prewarm",
  "sepgsql",
  "pgaudit",
];

function bad(message: string, fix: string): never {
  throw new OkmError("OKM1709", message, { fix: { summary: fix } });
}

/**
 * Declares transaction-local session settings.
 *
 * Each key becomes a key of `db.with()`. The name must have a dot and cannot
 * start with `app.tenant` or `app.unscoped` or be a built-in setting. Read it
 * in SQL as `NULLIF(current_setting('app.user_id', true), '')` before a cast:
 * after the transaction the setting reads as an empty string, not NULL.
 *
 * Without `signed` it does not authenticate. A role that can run SQL can set the same names.
 *
 * With `signed`, settings take no `name`. Each unit sends one signed context, the database
 * verifies it, and a policy reads a value through the getter of its key. A role that can run SQL
 * cannot forge one: it does not hold a key. Pass the value to `schema({ session })` too, so the
 * verifier, the getters, and the key table are in the catalog.
 *
 * @typeParam M - The declared settings
 * @param settings - Key to `{ name, type, required? }`, or `{ type, required? }` when signed. Types: text, uuid, int, bool, text[]
 * @param options - Logical role, the roles config that names it, `signed`, and `hatches`
 * @returns The context `connect({ session })` takes, including `handles`
 * @throws OkmError OKM1709 for a name, type, key, or hatch that is not accepted
 * @throws OkmError OKM1929 when `roles` is set before `bindSessionRoles()`
 */
export function sessionSettings<const M extends SignedSettingMap>(
  settings: M,
  options: SignedSessionOptions<M>,
): SessionContext<M>;
export function sessionSettings<const M extends SettingMap>(
  settings: M,
  options?: PlainSessionOptions<M>,
): SessionContext<M>;
export function sessionSettings(
  settings: AnySettingMap,
  options?: SessionOptions & {
    readonly signed?: SignedOptions | undefined;
    readonly hatches?: HatchOptions<AnySettingMap>;
  },
): SessionContext {
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    bad("sessionSettings() takes an object of settings.", "Pass { key: { name, type } }.");
  }
  if (options !== undefined) {
    closedKeys("sessionSettings()", options, ["role", "roles", "signed", "hatches"]);
    if (options.role !== undefined && typeof options.role !== "string") {
      refuseValue("sessionSettings()", "the option `role`", options.role, "Pass a role name.");
    }
  }
  const signed = readSigned(options?.signed);
  const entries: Entry[] = [];
  const names = new Set<string>();
  for (const key of Object.keys(settings)) {
    const decl = settings[key] as SettingDecl | SignedSettingDecl | null;
    if (typeof decl !== "object" || decl === null) {
      bad(
        `Setting ${key} needs { ${signed === undefined ? "name, " : ""}type }.`,
        signed === undefined
          ? "Pass { name: 'app.user_id', type: 'uuid' }."
          : "Pass { type: 'uuid' }.",
      );
    }
    closedKeys(
      `sessionSettings(${key})`,
      decl,
      signed === undefined ? ["name", "type", "required"] : ["type", "required"],
      signed !== undefined && "name" in decl
        ? "A signed session has no setting names: the names live inside the signed context."
        : undefined,
    );
    const { type, required } = decl;
    const name = signed === undefined ? checkName(key, (decl as SettingDecl).name) : checkKey(key);
    if (!TYPES.includes(type)) {
      bad(
        `Setting ${key} type ${String(type)} is not accepted.`,
        "Types: text, uuid, int, bool, text[].",
      );
    }
    if (required !== undefined && required !== true) {
      bad(
        `Setting ${key} required must be true when set.`,
        "Write required: true, or leave it out.",
      );
    }
    if (names.has(name))
      bad(`Setting name ${name} is declared twice.`, "Give each key its own name.");
    names.add(name);
    entries.push({ key, name, type, required: required === true });
  }
  const hatches = readHatches(options?.hatches, entries);
  const role = resolveRole(options?.role, options?.roles);
  const getters = signed === undefined ? [] : gettersOf(entries);
  let signer: Signer | undefined;
  const context = {
    hook: ((target, ctx) => install(target, ctx, entries, hatches)) satisfies SchemaHook,
    handles: handlesOf(entries, signed !== undefined) as SessionHandles<AnySettingMap>,
    openReadOnly,
    openWriteSql,
    ...(role !== undefined ? { role } : {}),
    ...(hatches !== undefined ? { hatches } : {}),
    ...(hatches?.trusted !== undefined
      ? { vetTrusted: trustedVet(hatches.by, hatches.trusted, entries) }
      : {}),
    ...(signed === undefined
      ? {}
      : {
          signed,
          signer: () =>
            (signer ??= createSigner(
              signed,
              new Set(entries.filter((entry) => entry.type === "text[]").map((e) => e.key)),
            )),
          keys: () => keyRows(signed.keys),
        }),
    contribute(input: SessionContribution): void {
      if (signed === undefined) return;
      contributeSigned(input.objects, {
        maxAge: signed.maxAge,
        getters,
        ...(input.tenant !== undefined ? { tenant: input.tenant } : {}),
      });
    },
  };
  return context as unknown as SessionContext;
}

/** The longest setting key: `okm_ctx_` and the key must fit an identifier. */
const KEY = /^[a-z][A-Za-z0-9]{0,40}$/;
const RESERVED_KEYS = ["tenant", "unscoped"];

function checkKey(key: string): string {
  if (!KEY.test(key) || RESERVED_KEYS.includes(key)) {
    bad(
      `Setting key ${key} is not accepted by a signed session.`,
      "Start with a lowercase letter, use letters and digits, at most 41 characters. tenant and unscoped are reserved.",
    );
  }
  return key;
}

function checkName(key: string, name: unknown): string {
  if (typeof name !== "string" || !name.includes(".")) {
    bad(
      `Setting ${key} name needs a dot, like app.user_id.`,
      "Prefix the name, as in app.user_id.",
    );
  }
  const lower = name.toLowerCase();
  if (OWN.some((own) => lower.startsWith(own)) || BUILT_IN.includes(lower.split(".")[0] ?? "")) {
    bad(
      `Setting ${key} name ${name} is taken by Postgres or okm.`,
      "Pick another name, such as app.user_id.",
    );
  }
  if (!NAME.test(lower)) {
    bad(
      `Setting ${key} name ${name} is not a setting name.`,
      "Use letters, digits and _ in dotted words.",
    );
  }
  return lower;
}

function readSigned(value: SignedOptions | undefined): SignedConfig | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuseValue("sessionSettings()", "the option `signed`", value, "Pass { keys, maxAge }.");
  }
  closedKeys("sessionSettings({ signed })", value, ["keys", "maxAge"]);
  if (!Array.isArray(value.keys)) {
    refuseValue(
      "sessionSettings({ signed })",
      "the option `keys`",
      value.keys,
      "Pass a list of secrets, newest first.",
    );
  }
  const maxAge = value.maxAge === undefined ? 30_000 : parseDuration(value.maxAge);
  if (maxAge === undefined || maxAge === 0) {
    refuseValue(
      "sessionSettings({ signed })",
      "the option `maxAge`",
      value.maxAge,
      'Pass a duration such as "30s".',
    );
  }
  // Refused here, at schema build, so a missing environment variable never reaches apply.
  keyBytes(value.keys);
  return { keys: value.keys, maxAge };
}

/** Reads `connect({ writeSql })`. The call itself is a lazy chunk. */
function openWriteSql(value: unknown, readOnly: boolean): true {
  if (value !== true) {
    refuseValue("connect()", "the option `writeSql`", value, "Pass true, or leave it out.");
  }
  if (readOnly) {
    throw new OkmError("OKM1120", "connect() takes readOnly or writeSql, not both.", {
      fix: { summary: "Open one client that reads and another that writes." },
    });
  }
  return value;
}

function trustedVet(
  by: string,
  allowed: readonly string[],
  entries: readonly Entry[],
): (settings: Pairs | undefined, call?: string) => void {
  const name = entries.find((entry) => entry.key === by)?.name;
  return (settings, call = "trusted()") => {
    const kind = settings?.find((pair) => pair[0] === name)?.[1];
    if (kind !== undefined && allowed.includes(kind)) return;
    refuseHatch(
      kind === undefined
        ? `${call} needs a caller kind. Call db.with({ ${by} }) first.`
        : `A caller of kind ${kind} may not call ${call}.`,
      `Only a caller whose ${by} is one of ${allowed.join(", ")} may call ${call}. Open the client with db.with({ ${by} }) first.`,
      { hatch: "trusted", kind: kind ?? "none" },
    );
  };
}

function readHatches(
  value: HatchOptions<AnySettingMap> | undefined,
  entries: readonly Entry[],
): HatchOptions<AnySettingMap> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuseValue("sessionSettings()", "the option `hatches`", value, "Pass { by, unscoped }.");
  }
  closedKeys("sessionSettings({ hatches })", value, ["by", "unscoped", "trusted"]);
  const by = entries.find((entry) => entry.key === value.by);
  if (by === undefined || by.type !== "text") {
    bad(
      `hatches.by ${String(value.by)} is not a declared text setting.`,
      `Name one of ${entries.map((entry) => entry.key).join(", ")}, declared as type text.`,
    );
  }
  for (const hatch of ["unscoped", "trusted"] as const) {
    const kinds = value[hatch];
    if (kinds === undefined) continue;
    if (!Array.isArray(kinds) || kinds.some((kind) => typeof kind !== "string")) {
      bad(`hatches.${hatch} is not a list of kinds.`, `Pass hatches.${hatch}: ["system"].`);
    }
  }
  return value;
}

/** `okm_ctx_<snake_case key>`, one getter per declared setting. */
function gettersOf(entries: readonly Entry[]): readonly GetterSpec[] {
  const seen = new Set<string>();
  return entries.map((entry) => {
    const name = `okm_ctx_${entry.key.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`)}`;
    if (seen.has(name) || name === "okm_ctx_tenant" || name === "okm_ctx_unscoped") {
      bad(
        `Setting ${entry.key} has the getter name ${name}, which another setting or okm uses.`,
        "Rename the key so its snake_case form is unique.",
      );
    }
    seen.add(name);
    return { name, key: entry.key, type: entry.type };
  });
}

function resolveRole(role: string | undefined, roles: RolesInput | undefined): string | undefined {
  if (role === undefined) return undefined;
  if (roles === undefined) return role;
  const resolve = readRoleResolver();
  if (resolve === undefined) {
    throw new OkmError("OKM1929", "sessionSettings() was given roles before bindSessionRoles().", {
      fix: { summary: "Import okmodel/session/role and call bindSessionRoles() first." },
    });
  }
  return resolve(role, roles);
}

function handlesOf(
  entries: readonly Entry[],
  signed: boolean,
): Readonly<Record<string, Expr<unknown, boolean, "stable">>> {
  const handles: Record<string, Expr<unknown, boolean, "stable">> = {};
  for (const entry of entries) {
    handles[entry.key] = signed ? signedHandle(entry) : setting(entry.name, wireType(entry.type));
  }
  return handles;
}

/**
 * A handle of a signed session: a call to the getter of its key.
 *
 * A policy prints it as `(select "ns"."okm_ctx_x"())` and links the policy to the function. A list
 * inside `includes()` prints with `::text[]` after the subselect. The
 * expression keeps the unqualified `public` name for a query, which is where the catalog is by
 * default.
 */
function signedHandle(entry: Entry): Expr<unknown, boolean, "stable"> {
  const name = `okm_ctx_${entry.key.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`)}`;
  // `call()` reads the array type from the result builder, so `includes()` casts a list. This is
  // the part of `t.text().array()` it reads, without loading the column builders here.
  const result = entry.type === "text[]" ? { state: { baseType: "text", dims: 1 } } : {};
  const handle = call<unknown, "stable">(`public.${name}`, result, { volatility: "stable" });
  return markCall(handle, {
    schema: "public",
    name,
    argTypes: [],
    args: [],
    select: true,
  }) as Expr<unknown, boolean, "stable">;
}

function wireType(type: SettingType): "text" | "uuid" | "integer" | "boolean" | "text[]" {
  if (type === "int") return "integer";
  if (type === "bool") return "boolean";
  return type;
}

function install(
  target: Record<string, unknown>,
  ctx: Parameters<SchemaHook>[1],
  entries: readonly Entry[],
  hatches: HatchOptions<AnySettingMap> | undefined,
): void {
  // The client-level call runs on every client, and a handle is built later, so the pool is wrapped here.
  if (ctx.table !== undefined) return;
  const held = ctx.session as
    | {
        pool: DriverPool;
        readonly scope?: Tenant;
        readonly settings?: Pairs;
        readonly role?: string;
        readonly tx?: object;
        readonly signer?: Signer;
        readonly readOnly?: ReadOnly;
        /** Set by `rlsTenancy` on a read-only client: its check, with the columns of this one. */
        readonly verifyRole?: () => Promise<void>;
        readonly schema: { readonly tenancy?: { readonly strategy?: string } };
      }
    | undefined;
  const set = ctx.set;
  if (set !== undefined)
    target.with = (values: unknown) =>
      set((was) => merge(entries, was, values, held?.signer !== undefined));
  // `trusted()` is a function, not a method. A tenant root has no table handle to read a session from, so the client carries the check.
  const readOnly = held?.readOnly;
  const vet =
    readOnly !== undefined
      ? (): never => {
          throw readOnly.refused("trusted");
        }
      : hatches?.trusted !== undefined
        ? trustedVet(hatches.by, hatches.trusted, entries)
        : undefined;
  if (vet !== undefined) {
    Object.defineProperty(target, Symbol.for("okm.vetTrusted"), {
      value: () => vet(held?.settings),
    });
  }
  if (hatches?.unscoped !== undefined && typeof target.unscoped === "function") {
    const open = target.unscoped as (reason: string) => unknown;
    const by = entries.find((entry) => entry.key === hatches.by)?.name;
    target.unscoped = (reason: string) => {
      const kind = held?.settings?.find((pair) => pair[0] === by)?.[1];
      if (kind === undefined || !(hatches.unscoped as readonly string[]).includes(kind)) {
        refuseHatch(
          kind === undefined
            ? `unscoped() needs a caller kind. Call db.with({ ${hatches.by} }) first.`
            : `A caller of kind ${kind} may not call unscoped().`,
          `Only a caller whose ${hatches.by} is one of ${(hatches.unscoped as readonly string[]).join(", ")} may call unscoped(). Open the client with db.with({ ${hatches.by} }) first.`,
          { hatch: "unscoped", kind: kind ?? "none" },
        );
      }
      return open(reason);
    };
  }
  if (held === undefined) return;
  const first = held.settings === undefined ? entries.find((entry) => entry.required) : undefined;
  const required =
    first === undefined
      ? undefined
      : (): never => {
          throw missing(first);
        };
  target.readSql ??= (text: unknown, options?: unknown) =>
    (readSqlModule ??= import("./read-sql.js")).then((mod) =>
      mod.readSql(held, text, options, required),
    );
  target.writeSql ??= (text: unknown, options?: unknown) =>
    (writeSqlModule ??= import("./write-sql.js")).then((mod) =>
      mod.writeSql(held, text, options, required),
    );
  const signer = held.signer;
  // A role or a read-only client wraps even with nothing else to set: the unit must not run as the login.
  const always = signer !== undefined || held.role !== undefined || readOnly !== undefined;
  if (held.settings === undefined) {
    if (entries.some((entry) => entry.required) && !("~refused" in held.pool)) {
      held.pool = refusing(held.pool, entries);
    }
    // A signed unit always sends its context, empty when it has none, so a session-level SET cannot stand in.
    if (!always) return;
  }
  const settings = held.settings ?? [];
  // Under rls a scoped client sets the tenant and these in one statement.
  if (!always && settings.length === 0) return;
  if (isWrapped(held.pool)) return;
  if (held.scope !== undefined && held.schema.tenancy?.strategy === "rls") return;
  held.pool = wrapPool(
    held.pool,
    undefined,
    settings,
    held.tx !== undefined,
    readOnly === undefined ? undefined : checkOf(held, readOnly),
    held.role,
    signer,
  );
}

/** The read-only check a root client's units wait for: the one `rlsTenancy` set, or its own. */
function checkOf(
  held: {
    readonly pool: DriverPool;
    readonly role?: string;
    readonly tx?: object;
    readonly verifyRole?: () => Promise<void>;
  },
  readOnly: ReadOnly,
): () => Promise<void> {
  if (held.verifyRole !== undefined) return held.verifyRole;
  // Under the refusing pool of a skipped with(), which fails every statement.
  const pool = (held.pool as { readonly [INNER]?: DriverPool })[INNER] ?? held.pool;
  const check = (): Promise<void> => readOnly.load().then((state) => state.check(pool, held.role));
  // `tx()` calls this before it reserves a connection.
  if (held.tx === undefined) {
    Object.defineProperty(pool, "okmEnsure", { value: check, configurable: true });
  }
  return check;
}

function merge(
  entries: readonly Entry[],
  was: Pairs | undefined,
  values: unknown,
  signed: boolean,
): Pairs {
  if (typeof values !== "object" || values === null || Array.isArray(values)) {
    bad("with() takes an object of values.", "Pass db.with({ userId }).");
  }
  const given = values as Readonly<Record<string, unknown>>;
  for (const key of Object.keys(given)) {
    if (!entries.some((entry) => entry.key === key)) {
      bad(`with() does not know ${key}.`, `Declared: ${entries.map((e) => e.key).join(", ")}.`);
    }
  }
  const next: [string, string][] = [];
  let absent: Entry | undefined;
  for (const entry of entries) {
    const value = given[entry.key];
    const text =
      value !== undefined
        ? wire(entry, value, signed)
        : was?.find((pair) => pair[0] === entry.name)?.[1];
    if (text !== undefined) next.push([entry.name, text]);
    else if (entry.required) absent ??= entry;
  }
  if (absent !== undefined) throw missing(absent);
  return next.sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

function wire(entry: Entry, value: unknown, signed: boolean): string {
  switch (entry.type) {
    case "text":
      if (typeof value === "string" && !value.includes("\0")) return value;
      break;
    case "uuid":
      if (typeof value === "string" && UUID.test(value)) return value.toLowerCase();
      break;
    case "int":
      if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
      break;
    case "text[]":
      if (
        Array.isArray(value) &&
        value.every((item) => item === null || (typeof item === "string" && !item.includes("\0")))
      ) {
        // A signed context carries the list as JSON. A plain setting carries a Postgres array literal.
        return signed ? JSON.stringify(value) : settingList(value as (string | null)[]);
      }
      break;
    default:
      if (typeof value === "boolean") return value ? "true" : "false";
  }
  const article = entry.type === "int" ? "an" : "a";
  return bad(
    `with() ${entry.key} is not ${article} ${entry.type}.`,
    `Pass ${article} ${entry.type} for ${entry.key}.`,
  );
}

function missing(entry: Entry): OkmError {
  return new OkmError("OKM1709", `Session setting ${entry.key} is required.`, {
    fix: { summary: `Call db.with({ ${entry.key} }) first.` },
  });
}

/** A pool that fails every statement, for a client that skipped `with()`. */
function refusing(pool: DriverPool, entries: readonly Entry[]): DriverPool {
  const first = entries.find((entry) => entry.required) as Entry;
  const fail = (): Promise<never> => Promise.reject(missing(first));
  const refused: DriverPool & { "~refused": true; [INNER]: DriverPool } = {
    ...pool,
    "~refused": true,
    [INNER]: pool,
    execute: fail,
    batch: fail,
  };
  if (pool.reserve !== undefined) refused.reserve = fail;
  if (pool.stream !== undefined) {
    refused.stream = () =>
      (async function* () {
        await fail();
        yield [];
      })();
  }
  return refused;
}
