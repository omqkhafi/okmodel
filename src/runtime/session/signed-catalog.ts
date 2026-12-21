/**
 * The database objects a signed session context needs.
 *
 * A verifier, one getter per setting plus the tenant and the unscoped flag, and the table of keys.
 * The verifier and the table live in the catalog's own namespace. Every name in their bodies is
 * schema-qualified: an unqualified operator in a getter is replaced by a custom operator earlier on
 * the caller's `search_path`, and the getter would answer what the attacker chose.
 */

import { column, constraint, table } from "../../contracts/catalog/object.js";
import { functionObject } from "../../contracts/catalog/routine.js";
import { staticNamespace } from "../../contracts/catalog/identity.js";
import type { CatalogObject, Provenance } from "../../contracts/catalog/types.js";
import {
  SESSION_PROVENANCE,
  TENANT_GETTER,
  UNSCOPED_GETTER,
} from "../../contracts/catalog/policy.js";

/** The verifier. */
export const VERIFIER = "okm_ctx";
/** The table of keys. */
export const KEY_TABLE = "okm_session_keys";
/** The table, schema-qualified and quoted, the way `to_regclass` resolves it without the search path. */
export const KEY_TABLE_REF = `"public"."${KEY_TABLE}"`;

const provenance: Provenance = { origin: "trait", name: SESSION_PROVENANCE };
const ns = staticNamespace("public");

/** Types a setting can declare, and the `pg_catalog` type each is read as. */
const SQL_TYPE = {
  text: "pg_catalog.text",
  uuid: "pg_catalog.uuid",
  int: "pg_catalog.int4",
  bool: "pg_catalog.bool",
  "text[]": "pg_catalog.text[]",
} as const;

/** The return type a getter declares, the way the server prints it. */
const RETURNS = {
  text: "text",
  uuid: "uuid",
  int: "integer",
  bool: "boolean",
  "text[]": "text[]",
} as const;

/** What one declared setting needs a getter for. */
export type GetterSpec = {
  /** The function name, `okm_ctx_<snake_case key>`. */
  readonly name: string;
  /** The key under `s` in the signed JSON. */
  readonly key: string;
  readonly type: keyof typeof SQL_TYPE;
};

const CTX = `"public".${VERIFIER}()`;
const GET = "OPERATOR(pg_catalog.->)";
const TEXT = "OPERATOR(pg_catalog.->>)";
const EQ = "OPERATOR(pg_catalog.=)";
const CONCAT = "OPERATOR(pg_catalog.||)";

function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * The body of `okm_ctx()`.
 *
 * Reads `okm.ctx`. Empty reads as no context. The signature is checked before the JSON is parsed,
 * so a forged context never reaches the parser and the hot path has no exception block.
 *
 * @param maxAge - How far the signed time may be from `now()`, in milliseconds
 * @returns The plpgsql body
 */
function verifierBody(maxAge: number): string {
  const deny = (reason: string): string =>
    `raise exception 'okm: the session context was refused' using errcode = '42501', detail = 'reason=${reason}';`;
  return `declare
  raw pg_catalog.text;
  v_kid pg_catalog.text;
  v_sig pg_catalog.text;
  v_body pg_catalog.text;
  first_dot pg_catalog.int4;
  second_dot pg_catalog.int4;
  v_ikey pg_catalog.bytea;
  v_okey pg_catalog.bytea;
  v_ctx pg_catalog.jsonb;
  v_ts pg_catalog.float8;
begin
  raw := pg_catalog.current_setting('okm.ctx', true);
  if raw is null or raw ${EQ} '' then
    return null;
  end if;
  first_dot := pg_catalog.strpos(raw, '.');
  if first_dot ${EQ} 0 then ${deny("signature")} end if;
  second_dot := pg_catalog.strpos(pg_catalog.substr(raw, first_dot + 1), '.');
  if second_dot ${EQ} 0 then ${deny("signature")} end if;
  second_dot := second_dot + first_dot;
  v_kid := pg_catalog.substr(raw, 1, first_dot - 1);
  v_sig := pg_catalog.substr(raw, first_dot + 1, second_dot - first_dot - 1);
  v_body := pg_catalog.substr(raw, second_dot + 1);
  select k.ikey, k.okey into v_ikey, v_okey from "public".${KEY_TABLE} k where k.kid ${EQ} v_kid;
  if not found then ${deny("key")} end if;
  if pg_catalog.encode(
       pg_catalog.sha256(v_okey ${CONCAT} pg_catalog.sha256(v_ikey ${CONCAT} pg_catalog.convert_to(v_body, 'UTF8'))),
       'hex') OPERATOR(pg_catalog.<>) v_sig then
    ${deny("signature")}
  end if;
  v_ctx := v_body::pg_catalog.jsonb;
  v_ts := (v_ctx ${TEXT} 'ts')::pg_catalog.float8;
  if v_ts is null
     or pg_catalog.abs(pg_catalog.date_part('epoch', pg_catalog.now()) * 1000 - v_ts) OPERATOR(pg_catalog.>) ${maxAge} then
    ${deny("stale")}
  end if;
  return v_ctx;
end;`;
}

/** The body of a getter whose answer is `value`, and which answers `absent` when there is no context. */
function getterBody(value: string, absent: string): string {
  return `declare
  c pg_catalog.jsonb;
begin
  c := ${CTX};
  if c is null then
    return ${absent};
  end if;
  return ${value};
end;`;
}

function scalarGetter(key: string, type: keyof typeof SQL_TYPE): string {
  const read = `nullif((c ${GET} 's') ${TEXT} ${literal(key)}, '')`;
  return getterBody(type === "text" ? read : `${read}::${SQL_TYPE[type]}`, "null");
}

function listGetter(key: string): string {
  return `declare
  c pg_catalog.jsonb;
  items pg_catalog.jsonb;
begin
  c := ${CTX};
  if c is null then
    return array[]::pg_catalog.text[];
  end if;
  items := (c ${GET} 's') ${GET} ${literal(key)};
  if items is null or pg_catalog.jsonb_typeof(items) OPERATOR(pg_catalog.<>) 'array' then
    return array[]::pg_catalog.text[];
  end if;
  return array(select pg_catalog.jsonb_array_elements_text(items));
end;`;
}

/**
 * The tenant getter: the tenant key, or null when there is no context or no tenant.
 *
 * @param type - The tenant key's type
 */
function tenantGetter(type: "uuid" | "text" | "integer" | "bigint"): string {
  const sql = { uuid: "uuid", text: "text", integer: "int4", bigint: "int8" }[type];
  const read = `nullif(c ${TEXT} 'tenant', '')`;
  return getterBody(type === "text" ? read : `${read}::pg_catalog.${sql}`, "null");
}

function unscopedGetter(): string {
  return getterBody(`coalesce((c ${TEXT} 'unscoped') ${EQ} 'true', false)`, "false");
}

/**
 * Appends the signed context's objects to the catalog.
 *
 * @param objects - Catalog objects collected so far
 * @param input - Verifier window, the getters for the declared settings, and the tenant key type
 */
export function contributeSigned(
  objects: CatalogObject[],
  input: {
    readonly maxAge: number;
    readonly getters: readonly GetterSpec[];
    readonly tenant?: "uuid" | "text" | "integer" | "bigint";
  },
): void {
  const parent = { namespace: ns, name: KEY_TABLE };
  objects.push(
    table({ namespace: ns, name: KEY_TABLE, provenance }),
    column({ parent, name: "kid", dataType: "text", nullable: false, provenance }),
    column({ parent, name: "ikey", dataType: "bytea", nullable: false, provenance }),
    column({ parent, name: "okey", dataType: "bytea", nullable: false, provenance }),
    constraint({
      parent,
      constraintKind: "primaryKey",
      columns: ["kid"],
      provenance,
    }),
  );
  const tableEdge = { kind: "table", namespace: ns, name: KEY_TABLE } as const;
  const verifier = { kind: "function", namespace: ns, name: VERIFIER, argTypes: [] } as const;
  objects.push(
    functionObject({
      namespace: ns,
      name: VERIFIER,
      returns: "jsonb",
      language: "plpgsql",
      volatility: "stable",
      security: "definer",
      searchPath: "pg_catalog, pg_temp",
      body: verifierBody(input.maxAge),
      provenance,
      dependencies: [tableEdge],
    }),
  );
  const getter = (name: string, returns: string, body: string): void => {
    objects.push(
      functionObject({
        namespace: ns,
        name,
        returns,
        language: "plpgsql",
        volatility: "stable",
        security: "invoker",
        body,
        provenance,
        dependencies: [verifier],
      }),
    );
  };
  for (const spec of input.getters) {
    getter(
      spec.name,
      RETURNS[spec.type],
      spec.type === "text[]" ? listGetter(spec.key) : scalarGetter(spec.key, spec.type),
    );
  }
  if (input.tenant !== undefined) {
    getter(TENANT_GETTER, input.tenant, tenantGetter(input.tenant));
    getter(UNSCOPED_GETTER, "boolean", unscopedGetter());
  }
}
