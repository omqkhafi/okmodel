/**
 * Row-level security policy catalog objects.
 *
 * The factory stores the record. It does not plan SQL. Postgres DDL stays in
 * the dialect. A schema that never imports `rlsTenancy` does not load this.
 */

import { catalogError } from "../error.js";
import {
  assertColumnIdentifier,
  assertIdentifier,
  assertStoredText,
  fitIdentifier,
  printedIdentifier,
} from "./identifier.js";
import { assertNamespace } from "./identity.js";
import { assertProvenance, normaliseEdges } from "./object.js";
import type {
  ObjectIdentity,
  ObjectRef,
  Owner,
  PolicyCommand,
  PolicyDefinition,
  PolicyObject,
  Provenance,
  TriggerCall,
} from "./types.js";

/** Input for {@link policyObject}. */
type PolicyInput = {
  readonly parent: ObjectRef;
  readonly name: string;
  readonly command: PolicyCommand;
  readonly expression: string;
  /** True when the table is `FORCE ROW LEVEL SECURITY`. */
  readonly force: boolean;
  /** Restrictive. Absent means permissive. */
  readonly restrictive?: true;
  /** `TO` role names. Absent means `PUBLIC` on an authored policy. */
  readonly roles?: readonly string[];
  /** The author wrote no `to`. */
  readonly unaddressed?: true;
  /** The role in {@link roles} that the roles config added. */
  readonly reader?: string;
  /** The {@link roles} the schema wrote, when the configured names differ. */
  readonly roleKeys?: readonly string[];
  /** `WITH CHECK` when it differs from `USING`. */
  readonly check?: string;
  /** `INSERT`: `expression` is `WITH CHECK` and there is no `USING`. */
  readonly checkOnly?: true;
  /** Row security is off on the table. The policy is still stored. */
  readonly disabled?: true;
  /** Stored on the envelope. Absent means the comment is not managed. */
  readonly comment?: string;
  readonly owner?: Owner;
  readonly provenance: Provenance;
  /** Typed function calls in the text. Each one is a dependency edge. */
  readonly calls?: readonly TriggerCall[];
  /** Extra edges. The parent table is always included. */
  readonly dependencies?: readonly ObjectIdentity[];
};

const POLICY_COMMANDS: readonly PolicyCommand[] = ["all", "select", "insert", "update", "delete"];

/**
 * Reports whether a policy is one `rlsTenancy` emits.
 *
 * Those policies omit every optional field. Their `CREATE POLICY` text stays
 * the text this version already shipped.
 *
 * @param definition - Policy definition
 * @returns `true` for the generated tenant and unscoped policies
 */
export function isLegacyPolicy(definition: PolicyDefinition): boolean {
  return (
    (definition.command === "all" || definition.command === "select") &&
    definition.restrictive !== true &&
    definition.roles === undefined &&
    definition.check === undefined &&
    definition.checkOnly !== true &&
    definition.disabled !== true
  );
}

/**
 * Reports whether a policy is one `rlsTenancy` emits.
 *
 * The name is `{table}_tenant` or `{table}_unscoped_select`. An authored
 * `PUBLIC` policy can have the same shape and is not this.
 *
 * @param object - Policy object
 * @returns `true` for the generated policies
 */
export function isGeneratedPolicy(object: {
  readonly identity: { readonly name: string; readonly parent: { readonly name: string } };
  readonly definition: PolicyDefinition;
}): boolean {
  if (!isLegacyPolicy(object.definition)) return false;
  const table = object.identity.parent.name;
  const name = object.identity.name;
  return name === `${table}_tenant` || name === `${table}_unscoped_select`;
}

/** The provenance name of everything a signed session context adds to the catalog. */
export const SESSION_PROVENANCE = "okm.session";

/** The getter functions a signed session context adds to the catalog's namespace. */
export const TENANT_GETTER = "okm_ctx_tenant";
export const UNSCOPED_GETTER = "okm_ctx_unscoped";

/**
 * How a generated policy reads the tenant and the unscoped flag.
 *
 * `plain` reads the settings `for()` sets, in a `(select ...)` so the planner
 * evaluates them once per statement. `signed` calls the getters of a signed
 * session context in the same wrapper.
 */
export type PolicyMode = "plain" | "signed";

/**
 * Predicate stored for `{table}_tenant`.
 *
 * The text is what `pg_get_expr` prints, so a replayed catalog matches.
 * An unset `app.tenant` becomes null and the comparison matches no row. The
 * read is a `(select ...)`, which PostgreSQL plans once per statement instead
 * of once per row. PostgreSQL drops a cast to the type the value already has,
 * so a `text` key is stored with no cast and no parentheses around `NULLIF`.
 * The other key types keep both. A `signed` policy calls
 * `"public"."okm_ctx_tenant"()`, and placement moves the schema name.
 *
 * @param column - SQL name of the tenant column
 * @param dataType - Postgres type of that column
 * @param mode - `plain` (default) or `signed`
 * @returns The `USING` and `WITH CHECK` expression
 */
export function tenantPolicyExpression(
  column: string,
  dataType: string,
  mode: PolicyMode = "plain",
): string {
  if (mode === "signed") {
    return `(${printedIdentifier(column)} = ( SELECT "public"."${TENANT_GETTER}"() AS ${TENANT_GETTER}))`;
  }
  const read = "NULLIF(current_setting('app.tenant'::text, true), ''::text)";
  const value = dataType === "text" ? read : `(${read})::${dataType}`;
  return `(${printedIdentifier(column)} = ( SELECT ${value} AS "nullif"))`;
}

/**
 * Predicate stored for `{table}_unscoped_select`.
 *
 * `SELECT` only. Writes stay on the tenant policy.
 *
 * @param mode - `plain` (default) or `signed`
 * @returns The `USING` expression
 */
export function unscopedPolicyExpression(mode: PolicyMode = "plain"): string {
  if (mode === "signed") {
    return `( SELECT "public"."${UNSCOPED_GETTER}"() AS ${UNSCOPED_GETTER})`;
  }
  return `(( SELECT current_setting('app.unscoped'::text, true) AS current_setting) = 'on'::text)`;
}

/** A schema name, quoted or bare, then a getter name, quoted or bare, then `(`. */
const GETTER_CALL = /(?:(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)\s*\.\s*)?"?(okm_ctx_[a-z0-9_]+)"?\(/g;

/**
 * Policy text with every getter call written the way a server prints it on the default search path.
 *
 * A server prints `public.okm_ctx_tenant()` as `okm_ctx_tenant()` and a call in another schema
 * with that schema in front, depending on the search path of the connection that reads it. The
 * author text names the schema and quotes both names. Compare two policy texts after this.
 *
 * @param text - A policy `USING` or `WITH CHECK`
 * @returns The text with `"schema"."okm_ctx_x"(` as `okm_ctx_x(`
 */
export function bareGetterCalls(text: string): string {
  return text.replace(GETTER_CALL, "$1(");
}

/**
 * Whether a policy filters reads: `for: "select"` or `for: "all"`.
 *
 * @param command - Policy command
 * @returns `true` when a SELECT runs the policy
 */
export function coversSelect(command: PolicyCommand): boolean {
  return command === "select" || command === "all";
}

/**
 * Builds a policy record.
 *
 * Identity is `(parent, name)`. A name past the dialect limit is fitted.
 *
 * @param input - Parent table, command, and expression
 * @returns The catalog object
 */
export function policyObject(input: PolicyInput): PolicyObject {
  assertNamespace(input.parent.namespace);
  assertIdentifier(input.parent.name, "policy parent");
  assertIdentifier(input.name, "policy");
  assertStoredText(input.expression, "policy expression");
  if (!POLICY_COMMANDS.includes(input.command)) {
    catalogError("OKM1020", `Policy ${input.name} command is not supported.`);
  }
  if (input.check !== undefined) assertStoredText(input.check, "policy check");
  if (input.comment !== undefined) assertStoredText(input.comment, "policy comment");
  assertProvenance(input.provenance);
  const calls = input.calls ?? [];
  for (const call of calls) {
    assertColumnIdentifier(call.name, "policy function");
    assertNamespace(call.namespace);
  }
  const parent: ObjectIdentity = {
    kind: "table",
    namespace: input.parent.namespace,
    name: input.parent.name,
  };
  const definition: PolicyDefinition = {
    command: input.command,
    expression: input.expression,
    force: input.force,
    ...(input.restrictive === true ? { restrictive: true as const } : {}),
    ...(input.roles !== undefined ? { roles: [...input.roles] } : {}),
    ...(input.unaddressed === true ? { unaddressed: true as const } : {}),
    ...(input.reader !== undefined ? { reader: input.reader } : {}),
    ...(input.roleKeys !== undefined ? { roleKeys: [...input.roleKeys] } : {}),
    ...(input.check !== undefined ? { check: input.check } : {}),
    ...(input.checkOnly === true ? { checkOnly: true as const } : {}),
    ...(input.disabled === true ? { disabled: true as const } : {}),
    ...(calls.length > 0
      ? {
          calls: calls.map((call) => ({
            namespace: call.namespace,
            name: call.name,
            argTypes: [...call.argTypes],
          })),
        }
      : {}),
  };
  const functions = calls.map((call): ObjectIdentity => ({
    kind: "function",
    namespace: call.namespace,
    name: call.name,
    argTypes: call.argTypes,
  }));
  return {
    kind: "policy",
    identity: { kind: "policy", parent: input.parent, name: fitIdentifier(input.name) },
    owner: input.owner ?? "managed",
    definition,
    dependencies: normaliseEdges([parent, ...(input.dependencies ?? []), ...functions]),
    provenance: input.provenance,
    ...(input.comment !== undefined ? { comment: input.comment } : {}),
  };
}
