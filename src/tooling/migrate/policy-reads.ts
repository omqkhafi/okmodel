/**
 * What a policy reads that the reporting role may not (OKM2136).
 *
 * PostgreSQL runs a policy's sub-selects with the privileges of the role that reads the table, so
 * a policy that looks up another table needs `select` on it. The catalog links a policy to the
 * tables it names and to the functions it calls. It holds no link to the columns of another table,
 * and none to a table written without quotes, so the SQL text answers those. The rule stays silent
 * on what it cannot read.
 */

import type {
  Catalog,
  CatalogObject,
  FunctionObject,
  MaterializedViewObject,
  PolicyObject,
  TableObject,
  ViewObject,
} from "../../contracts/catalog/types.js";
import { coversSelect, SESSION_PROVENANCE } from "../../contracts/catalog/policy.js";
import { normalizeRoles, type RolesInput } from "../../dialects/pg/role/config.js";
import { columnList } from "../../dialects/pg/role/sql.js";
import { decodeUnicodeNames, sqlTokens, type SqlToken } from "../../dialects/sql-scan.js";

/** A table, view, or materialized view, and the names of its columns. */
type Relation = {
  readonly object: TableObject | ViewObject | MaterializedViewObject;
  readonly columns: readonly string[];
};

/** What one statement reads of one relation. No column and not `all` still needs `select`. */
type Read = { readonly columns: Set<string>; all: boolean };

/** One policy that reads what the reporting role cannot. */
export type ReportingRead = {
  readonly table: string;
  readonly target: string;
  readonly reason: string;
};

/**
 * The reads of every policy that applies to the reporting role, against what that role holds.
 *
 * A read inside a `security definer` function, or a view that is not an invoker view, runs as the
 * owner and needs nothing from the reporting role.
 *
 * @param catalog - Built catalog, with the grants of the roles config
 * @param roles - Roles config, when the project has one
 * @param tables - Declared tables, to tell whether a table has a `grants` option
 * @returns One finding per policy and relation
 */
export function reportingReads(
  catalog: Catalog,
  roles: RolesInput | undefined,
  tables: readonly { readonly name: string; readonly options?: unknown }[] = [],
): readonly ReportingRead[] {
  if (roles === undefined) return [];
  const entries = normalizeRoles(roles);
  const reporting = entries.find((entry) => entry.key === "reporting");
  if (reporting === undefined || reporting.bypassRls !== undefined) return [];

  // The roles whose privileges and policies reach the reporting role through inherited membership.
  const holders = new Set<string>(["public", "reporting", reporting.name]);
  const walk = (memberOf: typeof reporting.memberOf): void => {
    for (const member of memberOf ?? []) {
      const name = typeof member === "string" ? member : member.role;
      if (typeof member !== "string" && member.inherit === false) continue;
      if (holders.has(name)) continue;
      holders.add(name);
      walk(entries.find((entry) => entry.name === name)?.memberOf);
    }
  };
  walk(reporting.memberOf);
  if (holders.has("pg_read_all_data")) return [];

  const relations = relationsOf(catalog);
  const functions = catalog.objects.filter(
    (object): object is FunctionObject => object.kind === "function",
  );
  const held = new Map<string, Read>();
  for (const object of catalog.objects) {
    if (object.kind !== "grant" || !holders.has(object.identity.role)) continue;
    const { object: target, privilege } = object.identity;
    const list = columnList(privilege);
    if ((list?.base ?? privilege) !== "SELECT") continue;
    const entry = readOf(held, target.name);
    if (list === undefined) entry.all = true;
    else for (const column of list.columns) entry.columns.add(column);
  }

  const found: ReportingRead[] = [];
  for (const policy of catalog.objects) {
    if (policy.kind !== "policy" || !applies(policy, holders)) continue;
    const table = policy.identity.parent.name;
    // A role that cannot read the table never runs its policy.
    if (!held.has(table)) continue;
    const reads = new Map<string, Read>();
    const context: Context = { relations, functions, reads, seen: new Set() };
    const text = `${policy.definition.expression}\n;${policy.definition.check ?? ""}`;
    scan(context, text, table);
    follow(context, policy, table);
    for (const [name, read] of [...reads].sort(([left], [right]) => (left < right ? -1 : 1))) {
      const relation = relations.get(name);
      if (relation === undefined) continue;
      const holds = held.get(name);
      if (holds?.all === true) continue;
      const wanted = read.all ? relation.columns : [...read.columns];
      const missing = wanted.filter((column) => holds?.columns.has(column) !== true).sort();
      if (holds !== undefined && missing.length === 0) continue;
      found.push({
        table,
        target: `${table}.${policy.identity.name}`,
        reason: reasonFor(reporting.name, table, name, holds, missing, relation, tables),
      });
    }
  }
  return found;
}

function reasonFor(
  role: string,
  table: string,
  name: string,
  holds: Read | undefined,
  missing: readonly string[],
  relation: Relation,
  tables: readonly { readonly name: string; readonly options?: unknown }[],
): string {
  const what =
    holds === undefined || missing.length === 0
      ? name
      : missing.map((column) => `${name}.${column}`).join(" and ");
  const columns = [...new Set([...(holds?.columns ?? []), ...missing])].sort();
  const value =
    columns.length === 0 ? '"read"' : `{ select: [${columns.map((c) => `"${c}"`).join(", ")}] }`;
  const declared = tables.some(
    (one) =>
      one.name === name &&
      (one.options as { readonly grants?: unknown } | undefined)?.grants !== undefined,
  );
  // A `grants` option replaces the baseline, so one added for the reporting role keeps the app's.
  const app =
    declared || relation.object.kind === "materializedView"
      ? ""
      : relation.object.kind === "table"
        ? 'app: "write", '
        : 'app: "read", ';
  return `the policy applies to ${role} and reads ${what}, which ${role} has no select on, so a read of ${table} as ${role} fails with permission denied. Grant it on ${name}: grants: { ${app}reporting: ${value} }`;
}

/** Whether a read by the reporting role runs this policy. */
function applies(policy: PolicyObject, holders: ReadonlySet<string>): boolean {
  if (!coversSelect(policy.definition.command) || policy.definition.disabled === true) return false;
  return policy.definition.roles?.some((role) => holders.has(role)) ?? true;
}

function relationsOf(catalog: Catalog): ReadonlyMap<string, Relation> {
  const columns = new Map<string, string[]>();
  for (const object of catalog.objects) {
    if (object.kind !== "column") continue;
    const list = columns.get(object.identity.parent.name) ?? [];
    list.push(object.identity.name);
    columns.set(object.identity.parent.name, list);
  }
  const relations = new Map<string, Relation>();
  for (const object of catalog.objects) {
    if (object.kind !== "table" && object.kind !== "view" && object.kind !== "materializedView") {
      continue;
    }
    // okm grants nothing on these, and the key table of a signed session is read by its getters.
    if (object.owner === "ignored" || object.owner === "external") continue;
    if (object.provenance.name === SESSION_PROVENANCE) continue;
    const name = object.identity.name;
    relations.set(name, {
      object,
      columns:
        object.kind === "table"
          ? (columns.get(name) ?? [])
          : object.definition.columns.map((column) => column.name),
    });
  }
  return relations;
}

type Context = {
  readonly relations: ReadonlyMap<string, Relation>;
  readonly functions: readonly FunctionObject[];
  readonly reads: Map<string, Read>;
  /** Functions and views already read. */
  readonly seen: Set<CatalogObject>;
};

/** Adds what a policy or a function links to, where its text did not show the read. */
function follow(context: Context, from: PolicyObject | FunctionObject, own?: string): void {
  const ownColumns = own === undefined ? [] : (context.relations.get(own)?.columns ?? []);
  for (const { target } of from.dependencies) {
    if (target.kind === "table") {
      // A policy links a table by its quoted name, which is also how it names its own column.
      if (target.name === own || ownColumns.includes(target.name)) continue;
      readOf(context.reads, target.name);
    } else if (target.kind === "function") {
      for (const fn of context.functions) {
        if (fn.identity.name === target.name) call(context, fn);
      }
    }
  }
}

/** Reads of a function that runs as its caller. */
function call(context: Context, fn: FunctionObject): void {
  if (fn.definition.security === "definer" || context.seen.has(fn)) return;
  context.seen.add(fn);
  scan(context, fn.definition.body);
  follow(context, fn);
}

/** The names a `select` reads from, by alias, inside the `select` around it. */
type Scope = { readonly sources: Map<string, string>; readonly parent: Scope | undefined };

/** A word that takes a parenthesis and reads `from` inside it as something else. */
const FROM_FUNCTIONS = new Set(["extract", "substring", "trim", "overlay"]);

/** Words that can follow a relation, so they are not its alias. */
const AFTER_RELATION = new Set(
  "cross except for full group having inner intersect join left limit natural offset on order right tablesample union using where window".split(
    " ",
  ),
);

/**
 * Records the relations and columns one SQL text reads.
 *
 * @param own - The table of a policy. Its columns need no privilege
 */
function scan(context: Context, sql: string, own?: string): void {
  const tokens = sqlTokens(decodeUnicodeNames(sql));
  if (tokens === undefined) return;
  const isName = (token: SqlToken | undefined): token is SqlToken =>
    token !== undefined && (token.kind === "word" || token.kind === "ident");
  const isSymbol = (at: number, symbol: string): boolean =>
    tokens[at]?.kind === "symbol" && tokens[at].text === symbol;
  const isWord = (at: number, ...words: readonly string[]): boolean =>
    tokens[at]?.kind === "word" && words.includes(tokens[at].text);

  const root: Scope = {
    sources: new Map(own === undefined ? [] : [[own, own]]),
    parent: undefined,
  };
  const scopes: Scope[] = [];
  const used = new Set<number>();

  // First the sources of every select, so a column can name one written after it.
  const groups: { readonly scope: Scope; readonly fromFunction: boolean }[] = [];
  let scope = root;
  let fromFunction = false;
  for (let at = 0; at < tokens.length; at += 1) {
    scopes[at] = scope;
    if (isSymbol(at, "(")) {
      groups.push({ scope, fromFunction });
      fromFunction = tokens[at - 1]?.kind === "word" && FROM_FUNCTIONS.has(tokens[at - 1]!.text);
      if (isWord(at + 1, "select", "with")) scope = { sources: new Map(), parent: scope };
      continue;
    }
    if (isSymbol(at, ")")) {
      ({ scope, fromFunction } = groups.pop() ?? { scope: root, fromFunction: false });
      continue;
    }
    if (!isWord(at, "from", "join") || fromFunction || isWord(at - 1, "distinct")) continue;
    let next = at + 1;
    for (;;) {
      while (isSymbol(next, "(") && !isWord(next + 1, "select", "with")) next += 1;
      if (isWord(next, "only", "lateral")) next += 1;
      if (!isName(tokens[next])) break;
      let end = next;
      while (isSymbol(end + 1, ".") && isName(tokens[end + 2])) end += 2;
      // A function in FROM is a call, which the column pass reads.
      if (isSymbol(end + 1, "(")) break;
      const name = tokens[end]!.text;
      for (let index = next; index <= end; index += 1) used.add(index);
      let alias = name;
      let after = end + 1;
      if (isWord(after, "as")) after += 1;
      const word = tokens[after];
      if (isName(word) && !(word.kind === "word" && AFTER_RELATION.has(word.text))) {
        alias = word.text;
        used.add(after);
        after += 1;
      }
      if (context.relations.has(name)) {
        scope.sources.set(alias, name);
        readOf(context.reads, name);
      }
      if (!isSymbol(after, ",")) break;
      next = after + 1;
    }
  }

  const find = (from: Scope, alias: string): string | undefined =>
    from.sources.get(alias) ?? (from.parent && find(from.parent, alias));
  /** The sources of the nearest select that has a column of this name. */
  const holding = (from: Scope, column: string): readonly string[] => {
    const here = [...from.sources.values()].filter((name) =>
      context.relations.get(name)?.columns.includes(column),
    );
    return here.length > 0 || from.parent === undefined ? here : holding(from.parent, column);
  };
  const note = (name: string, column: string): void => {
    if (name === own) return;
    const read = readOf(context.reads, name);
    if (column === "*") read.all = true;
    else if (context.relations.get(name)?.columns.includes(column)) read.columns.add(column);
  };

  for (let at = 0; at < tokens.length; at += 1) {
    const here = scopes[at] ?? root;
    const token = tokens[at]!;
    if (used.has(at)) continue;
    if (isSymbol(at, "*") && (isWord(at - 1, "select") || isSymbol(at - 1, ","))) {
      if (isWord(at + 1, "from") || isSymbol(at + 1, ",")) {
        for (const name of here.sources.values()) note(name, "*");
      }
      continue;
    }
    // `.x` was read with its qualifier, `::x` is a type, and `as x` is a new name.
    if (!isName(token) || isSymbol(at - 1, ".") || isSymbol(at - 1, ":") || isWord(at - 1, "as")) {
      continue;
    }
    if (isSymbol(at + 1, ".")) {
      let end = at;
      while (isSymbol(end + 1, ".") && (isName(tokens[end + 2]) || isSymbol(end + 2, "*")))
        end += 2;
      const column = tokens[end]!.text;
      const qualifier = tokens[end - 2]?.text ?? token.text;
      if (isSymbol(end + 1, "(")) {
        for (const fn of context.functions) if (fn.identity.name === column) call(context, fn);
        continue;
      }
      const name = find(here, qualifier);
      if (name !== undefined) note(name, column);
      continue;
    }
    if (isSymbol(at + 1, "(")) {
      for (const fn of context.functions) if (fn.identity.name === token.text) call(context, fn);
      continue;
    }
    // `date '2020-01-01'` names a type.
    if (tokens[at + 1]?.kind === "string") continue;
    const sources = holding(here, token.text);
    for (const name of sources) note(name, token.text);
    // An alias on its own is the whole row.
    const row = sources.length === 0 ? find(here, token.text) : undefined;
    if (row !== undefined) note(row, "*");
  }

  // An invoker view reads its tables as the caller too.
  for (const name of context.reads.keys()) {
    const object = context.relations.get(name)?.object;
    if (object?.kind !== "view" || object.definition.securityInvoker !== true) continue;
    if (context.seen.has(object)) continue;
    context.seen.add(object);
    scan(context, object.definition.query);
  }
}

function readOf(reads: Map<string, Read>, name: string): Read {
  let read = reads.get(name);
  if (read === undefined) reads.set(name, (read = { columns: new Set(), all: false }));
  return read;
}
