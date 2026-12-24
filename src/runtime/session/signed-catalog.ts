/**
 * The database objects a signed session context needs.
 *
 * A verifier, one getter per setting plus the tenant and the unscoped flag, and the table of keys.
 * The verifier and the table live in the catalog's own namespace. Every name in their bodies is
 * schema-qualified: an unqualified operator in a getter is replaced by a custom operator earlier on
 * the caller's `search_path`, and the getter would answer what the attacker chose. `nullif` and
 * `is distinct from` look their operator up the same way, so a body uses neither.
 *
 * The getters are PL/pgSQL, which caches its plan. A SQL-language getter costs more per statement.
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
const NE = "OPERATOR(pg_catalog.<>)";

function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * The text a signed context holds when it is unscoped.
 *
 * `createSigner` in `signed.ts` writes the flag as `JSON.stringify` prints `unscoped: true`, and
 * the unscoped getter looks for exactly this text. Change both together.
 */
const UNSCOPED_FLAG = '"unscoped":true';

/**
 * The body of `okm_ctx()`.
 *
 * Reads `okm.ctx`. Empty reads as no context. The text is `kid.signature.body`: 16 characters, 64,
 * then the rest. The signature is checked before the JSON is parsed, so a forged context never
 * reaches the parser and the hot path has no exception block.
 *
 * @param maxAge - How far the signed time may be from `now()`, in milliseconds
 * @returns The plpgsql body
 */
function verifierBody(maxAge: number): string {
  const refuse = `raise exception 'okm: the session context was refused' using errcode = '42501', detail =`;
  const misplacedDot = `pg_catalog.substr(raw, 17, 1) ${NE} '.' or pg_catalog.substr(raw, 82, 1) ${NE} '.'`;
  return `declare
  raw pg_catalog.text := pg_catalog.current_setting('okm.ctx', true);
  good pg_catalog.bool;
  ctx pg_catalog.jsonb;
begin
  if raw is null or raw ${EQ} '' then
    return null;
  end if;
  select pg_catalog.encode(
           pg_catalog.sha256(k.okey ${CONCAT} pg_catalog.sha256(k.ikey ${CONCAT} pg_catalog.convert_to(pg_catalog.substr(raw, 83), 'UTF8'))),
           'hex') ${EQ} pg_catalog.substr(raw, 18, 64)
    into good
    from "public".${KEY_TABLE} k
    where k.kid ${EQ} pg_catalog.substr(raw, 1, 16);
  if good is not true or ${misplacedDot} then
    ${refuse} case when good is not null or ${misplacedDot} then 'reason=signature' else 'reason=key' end;
  end if;
  ctx := pg_catalog.substr(raw, 83)::pg_catalog.jsonb;
  if (pg_catalog.abs(pg_catalog.date_part('epoch', pg_catalog.now()) OPERATOR(pg_catalog.*) 1000
        OPERATOR(pg_catalog.-) (ctx ${TEXT} 'ts')::pg_catalog.float8) OPERATOR(pg_catalog.<=) ${maxAge}) is not true then
    ${refuse} 'reason=stale';
  end if;
  return ctx;
end;`;
}

/**
 * A getter of one scalar: `source` as text, then cast to `cast`. An empty value is null. It has
 * no `nullif`, which finds `=` through the caller's `search_path`.
 */
function scalarBody(source: string, cast: string | undefined): string {
  return `declare
  v pg_catalog.text := ${source};
begin
  if v ${EQ} '' then
    return null;
  end if;
  return ${cast === undefined ? "v" : `v::${cast}`};
end;`;
}

function scalarGetter(key: string, type: keyof typeof SQL_TYPE): string {
  return scalarBody(
    `(${CTX} ${GET} 's') ${TEXT} ${literal(key)}`,
    type === "text" ? undefined : SQL_TYPE[type],
  );
}

function listGetter(key: string): string {
  return `declare
  items pg_catalog.jsonb := (${CTX} ${GET} 's') ${GET} ${literal(key)};
begin
  if pg_catalog.jsonb_typeof(items) ${EQ} 'array' then
    return array(select pg_catalog.jsonb_array_elements_text(items));
  end if;
  return array[]::pg_catalog.text[];
end;`;
}

/**
 * The tenant getter: the tenant key, or null when there is no context or no tenant.
 *
 * @param type - The tenant key's type
 */
function tenantGetter(type: "uuid" | "text" | "integer" | "bigint"): string {
  const sql = { uuid: "uuid", text: undefined, integer: "int4", bigint: "int8" }[type];
  return scalarBody(`${CTX} ${TEXT} 'tenant'`, sql === undefined ? undefined : `pg_catalog.${sql}`);
}

/**
 * The unscoped getter. It answers no without the HMAC when the text does not hold the flag.
 *
 * An unverified `false` is what any login gets by setting `okm.ctx` to `''`. A `true` is always
 * verified. The JSON escapes a quote inside a value, so a value never reads as the flag.
 */
function unscopedGetter(): string {
  return `begin
  if pg_catalog.strpos(pg_catalog.current_setting('okm.ctx', true), ${literal(UNSCOPED_FLAG)}) OPERATOR(pg_catalog.>) 0 then
    return coalesce((${CTX} ${TEXT} 'unscoped') ${EQ} 'true', false);
  end if;
  return false;
end;`;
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
      parallel: "safe",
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
        parallel: "safe",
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
