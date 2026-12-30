/**
 * Schema warnings for row-level security policies.
 *
 * `okm check` reads these. A cycle is refused earlier, when the schema builds.
 */

import { coversSelect, isGeneratedPolicy } from "../../contracts/catalog/policy.js";
import type { Catalog, PolicyObject } from "../../contracts/catalog/types.js";
import { normalizeRoles, type RolesInput } from "../../dialects/pg/role/config.js";
import { warningRule, type WarningRule } from "../../runtime/warnings/catalog.js";
import { reportingReads } from "./policy-reads.js";

/** One finding, before levels and ignores. */
type PolicyFound = {
  readonly rule: WarningRule;
  readonly table: string;
  readonly target: string;
  readonly reason: string;
  readonly location?: { readonly file: string; readonly line: number };
};

/**
 * Policy findings for one catalog.
 *
 * @param catalog - Built catalog
 * @param roles - Roles config, when the project has one
 * @param tables - Declared tables with their options
 * @returns Findings in rule order
 */
export function policyFindings(
  catalog: Catalog,
  roles: RolesInput | undefined,
  tables?: readonly { readonly name: string; readonly options?: unknown }[],
): readonly PolicyFound[] {
  const policies = catalog.objects.filter(
    (object): object is PolicyObject => object.kind === "policy",
  );
  const found: PolicyFound[] = [];
  const known = new Set<string>();
  const bypass = new Set<string>();
  const entries = roles === undefined ? [] : normalizeRoles(roles);
  const app = entries.find((entry) => entry.key === "app")?.name;
  const reporting = entries.find((entry) => entry.key === "reporting");
  if (roles !== undefined) {
    for (const entry of entries) {
      known.add(entry.key);
      known.add(entry.name);
      if (entry.bypassRls !== undefined || entry.key === "migration") {
        bypass.add(entry.key);
        bypass.add(entry.name);
      }
    }
  }
  const indexes = new Map<string, string[][]>();
  const forced = new Set<string>();
  for (const object of catalog.objects) {
    if (object.kind === "index") {
      const table = object.identity.parent.name;
      const columns = [...object.definition.columns];
      const list = indexes.get(table) ?? [];
      list.push(columns);
      indexes.set(table, list);
    }
  }
  for (const policy of policies) {
    if (policy.definition.force) forced.add(policy.identity.parent.name);
  }
  for (const policy of policies) {
    if (isGeneratedPolicy(policy)) continue;
    const table = policy.identity.parent.name;
    const name = `${table}.${policy.identity.name}`;
    if (policy.definition.disabled === true) {
      push(
        found,
        "policy-while-disabled",
        table,
        name,
        "row security is off, so this policy does not run",
      );
    }
    if (policy.definition.restrictive === true && policy.definition.command === "select") {
      push(
        found,
        "policy-returning",
        table,
        name,
        "a restrictive SELECT policy changes INSERT and DELETE RETURNING",
      );
    }
    if (policy.definition.command === "update" && !hasSelect(policies, policy)) {
      push(
        found,
        "policy-update-without-select",
        table,
        name,
        "an UPDATE with no SELECT policy for this role matches zero rows",
      );
    }
    for (const role of policy.definition.roles ?? []) {
      if (roles !== undefined && !known.has(role)) {
        push(found, "policy-unknown-role", table, name, `role ${role} is not in the roles config`);
      }
      if (bypass.has(role)) {
        push(found, "policy-bypass-role", table, name, `role ${role} bypasses row security`);
      }
    }
    const held = policy.definition.roles;
    if (
      app !== undefined &&
      reporting !== undefined &&
      coversSelect(policy.definition.command) &&
      policy.definition.disabled !== true &&
      held?.some((role) => role === "app" || role === app) === true &&
      !held.some(
        (role) =>
          role === "reporting" || role === reporting.name || isMember(reporting, role, entries),
      )
    ) {
      const differs =
        policy.definition.restrictive === true
          ? `${reporting.name} reads rows this restrictive policy hides from ${app}`
          : `${reporting.name} misses rows this permissive policy lets ${app} read`;
      push(
        found,
        "policy-reporting-role",
        table,
        name,
        `the policy applies to ${app} and not to the reporting role, so ${differs}. Remove to, or name ${reporting.name} in it`,
      );
    }
    const text = `${policy.definition.expression}\n${policy.definition.check ?? ""}`;
    if (outsideSelect(text)) {
      push(
        found,
        "policy-setting-outside-select",
        table,
        name,
        "current_setting or a function call is outside (select ...)",
      );
    }
    for (const edge of policy.dependencies) {
      if (edge.target.kind !== "column" || edge.target.parent.name !== table) continue;
      const column = edge.target.name;
      const leading = (indexes.get(table) ?? []).some((columns) => columns[0] === column);
      if (!leading) {
        push(
          found,
          "policy-unindexed",
          table,
          `${name}.${column}`,
          `${column} is not a leading index column`,
        );
      }
    }
  }
  for (const object of catalog.objects) {
    if (object.kind !== "function" || object.definition.security !== "definer") continue;
    const reads = new Set<string>();
    for (const edge of object.dependencies) {
      if (edge.target.kind === "table") reads.add(edge.target.name);
    }
    for (const table of forced) {
      if (object.definition.body.includes(`"${table}"`) || reads.has(table)) {
        push(
          found,
          "policy-definer-forced",
          table,
          object.identity.name,
          `this security definer function reads forced table ${table}`,
        );
      }
    }
  }
  for (const read of reportingReads(catalog, roles, tables)) {
    push(found, "policy-reporting-read", read.table, read.target, read.reason);
  }
  return found;
}

/** Whether `role` inherits `parent`, so a policy for `parent` applies to it. */
function isMember(
  role: NormalizedRoleLike,
  parent: string,
  entries: readonly NormalizedRoleLike[],
  seen: Set<string> = new Set(),
): boolean {
  return (role.memberOf ?? []).some((member) => {
    const name = typeof member === "string" ? member : member.role;
    if (typeof member !== "string" && member.inherit === false) return false;
    if (name === parent) return true;
    if (seen.has(name)) return false;
    seen.add(name);
    const next = entries.find((entry) => entry.name === name);
    return next !== undefined && isMember(next, parent, entries, seen);
  });
}

function hasSelect(policies: readonly PolicyObject[], update: PolicyObject): boolean {
  const roles = new Set(update.definition.roles ?? ["public"]);
  return policies.some((policy) => {
    if (policy.identity.parent.name !== update.identity.parent.name) return false;
    if (policy.definition.command !== "select" && policy.definition.command !== "all") return false;
    const theirs = policy.definition.roles ?? ["public"];
    return theirs.some((role) => roles.has(role));
  });
}

function outsideSelect(text: string): boolean {
  const lower = text.toLowerCase();
  let at = 0;
  while (at < lower.length) {
    const found = lower.indexOf("current_setting(", at);
    if (found < 0) break;
    const before = lower.slice(Math.max(0, found - 80), found);
    if (!before.includes("select")) return true;
    at = found + "current_setting(".length;
  }
  const trimmed = lower.trim();
  return /^[a-z_][a-z0-9_.]*\s*\(/.test(trimmed) && !trimmed.startsWith("(select");
}

function push(
  found: PolicyFound[],
  rule: string,
  table: string,
  target: string,
  reason: string,
): void {
  const registered = warningRule(rule);
  if (registered === undefined) return;
  found.push({ rule: registered, table, target, reason });
}

/** What `pg_read_all_data` and `pg_write_all_data` hold on every table. */
const PREDEFINED: Readonly<Record<string, readonly string[]>> = {
  pg_read_all_data: ["SELECT"],
  pg_write_all_data: ["INSERT", "UPDATE", "DELETE"],
};

/**
 * Tables whose `grants` name a role that inherits a privilege the role's own list leaves out.
 *
 * Membership is a floor in PostgreSQL: `console: []` removes nothing from a role that is a member of
 * `app`. The rule walks `memberOf` through every chain, skips an edge declared `inherit: false`, and
 * counts `pg_read_all_data` and `pg_write_all_data`. A table that does not name the member stays silent,
 * and so does a table with no `grants` option, which uses the baseline.
 *
 * @param input - Built schema: its tables carry the `grants` option
 * @param roles - Roles config, when the project has one
 * @param noInherit - SQL names of roles a PostgreSQL 15 target holds as `NOINHERIT`
 * @returns Findings in table and role order
 */
export function inheritedPrivilegeFindings(
  input: {
    readonly tables?: readonly { readonly name: string; readonly options?: unknown }[];
    readonly model: Readonly<Record<string, { readonly sql: string }>>;
  },
  roles: RolesInput | undefined,
  noInherit: ReadonlySet<string> = new Set(),
): readonly PolicyFound[] {
  const rule = warningRule("inherited-privilege");
  if (roles === undefined || rule === undefined || input.tables === undefined) return [];
  const entries = normalizeRoles(roles);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const found: PolicyFound[] = [];
  for (const declared of input.tables) {
    const grants = (declared.options as { readonly grants?: unknown } | undefined)?.grants;
    if (grants === null || typeof grants !== "object" || Array.isArray(grants)) continue;
    const sql = input.model[declared.name]?.sql ?? declared.name;
    const lists = new Map<string, readonly string[]>();
    for (const [key, value] of Object.entries(grants)) {
      const privileges = tablePrivileges(value);
      if (privileges !== undefined) lists.set(key, privileges);
    }
    for (const entry of entries) {
      const own = lists.get(entry.key);
      if (own === undefined) continue;
      const inherited = new Map<string, Set<string>>();
      const seen = new Set<string>([entry.name]);
      const walk = (role: NormalizedRoleLike): void => {
        if (noInherit.has(role.name)) return;
        for (const member of role.memberOf ?? []) {
          const name = typeof member === "string" ? member : member.role;
          if (typeof member !== "string" && member.inherit === false) continue;
          if (seen.has(name)) continue;
          seen.add(name);
          const parent = byName.get(name);
          const held: readonly string[] =
            parent !== undefined ? (lists.get(parent.key) ?? []) : (PREDEFINED[name] ?? []);
          const label = parent?.key ?? name;
          for (const privilege of held) {
            if (own.includes(privilege)) continue;
            const sources = inherited.get(privilege) ?? new Set<string>();
            sources.add(label);
            inherited.set(privilege, sources);
          }
          if (parent !== undefined) walk(parent);
        }
      };
      walk(entry);
      if (inherited.size === 0) continue;
      const privileges = [...inherited.keys()].sort();
      const via = [...new Set([...inherited.values()].flatMap((set) => [...set]))].sort();
      const list = `${entry.key}: [${own.map((item) => `"${item.toLowerCase()}"`).join(", ")}]`;
      found.push({
        rule,
        table: sql,
        target: sql,
        reason: `${entry.key} is a member of ${via.join(" and ")} and inherits ${privileges.join(", ")} on ${sql}; \`${list}\` does not remove it.`,
      });
    }
  }
  return found;
}

type NormalizedRoleLike = ReturnType<typeof normalizeRoles>[number];

/** Table-level privileges of one `grants` value, in upper case. Column lists and `public` are not table-level. */
function tablePrivileges(value: unknown): readonly string[] | undefined {
  if (value === "read") return ["SELECT"];
  if (value === "write") return ["SELECT", "INSERT", "UPDATE", "DELETE"];
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item) => (typeof item === "string" ? [item.toUpperCase()] : []));
}
