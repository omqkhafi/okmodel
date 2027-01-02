/**
 * Which file each declaration of `okm pull` goes in, and in what order.
 *
 * A table that calls a function imports it, and a function may depend on a table, so no file can
 * hold every function. A function or a view that no table needs stays in the schema file. One that
 * a table needs has a file of its own. Declarations that name each other, such as a table whose
 * default calls a function that reads it, share the file of the table: no file imports a file that
 * imports it back, whichever is loaded first.
 */

import type { RenderedDeclaration, RoutineDeclaration } from "./pull-routines.js";

/** One table declaration and what it names. */
export type TableDeclaration = RenderedDeclaration & {
  readonly binding: string;
  /** Bindings of the functions its expressions call. */
  readonly refs: readonly string[];
};

/** A file under the directory of the schema file or of the tables. */
export type LaidFile = {
  /** `tables`, `functions`, or `views`. */
  readonly folder: "tables" | "functions" | "views";
  /** The binding the file is named for. */
  readonly stem: string;
  /** Declarations in order. Each is exported. */
  readonly declarations: readonly RenderedDeclaration[];
  /** Bindings of other files the declarations name, by file. */
  readonly needs: ReadonlyMap<LaidFile, readonly string[]>;
};

/** Where every declaration went. */
export type Layout = {
  readonly files: readonly LaidFile[];
  /** Functions and the views they need, then the other views, as the schema file holds them. */
  readonly before: readonly RenderedDeclaration[];
  readonly after: readonly RenderedDeclaration[];
  /** Bindings the schema file takes from other files, by file. */
  readonly imports: ReadonlyMap<LaidFile, readonly string[]>;
  /** The file of each table binding. */
  readonly tables: ReadonlyMap<string, LaidFile>;
  /** Calls written as text, because the two name each other and neither can be declared first. */
  readonly unlinked: readonly { readonly from: string; readonly to: string }[];
};

type Node =
  | { readonly kind: "table"; readonly binding: string; readonly table: TableDeclaration }
  | {
      readonly kind: "function" | "view";
      readonly binding: string;
      readonly routine: RoutineDeclaration;
    };

type Filing = {
  readonly folder: LaidFile["folder"];
  readonly stem: string;
  readonly declarations: RenderedDeclaration[];
  readonly needs: Map<LaidFile, string[]>;
};

/**
 * Places the declarations.
 *
 * @param tables - Tables, in name order
 * @param routines - Functions, then views
 * @param late - Bindings of PL/pgSQL functions, whose bodies PostgreSQL reads when they run
 * @returns The files, and what the schema file holds
 */
export function layoutPull(
  tables: readonly TableDeclaration[],
  routines: readonly RoutineDeclaration[],
  late: ReadonlySet<string>,
): Layout {
  const functions = routines.filter((item) => item.kind === "function");
  const nodes: Node[] = [
    ...functions.map((routine): Node => ({ kind: "function", binding: routine.binding, routine })),
    ...tables.map((table): Node => ({ kind: "table", binding: table.binding, table })),
    ...routines
      .filter((item) => item.kind === "view")
      .map((routine): Node => ({ kind: "view", binding: routine.binding, routine })),
  ];
  const byBinding = new Map(nodes.map((node) => [node.binding, node]));
  const refsOf = (node: Node): readonly string[] =>
    (node.kind === "table" ? node.table.refs : node.routine.refs).filter(
      (ref) => ref !== node.binding && byBinding.has(ref),
    );
  const needed = new Set<string>();
  const need = (binding: string): void => {
    const node = byBinding.get(binding);
    if (node === undefined || node.kind === "table" || needed.has(binding)) return;
    needed.add(binding);
    for (const ref of refsOf(node)) need(ref);
  };
  for (const table of tables) for (const ref of table.refs) need(ref);

  const groups = components(nodes, refsOf);
  const group = new Map(groups.flatMap((names, at) => names.map((name) => [name, at])));
  const home = new Map<string, Filing>();
  const filings: Filing[] = [];
  const cyclic = new Set<string>();
  for (const members of groups) {
    const first = tables.find((table) => members.includes(table.binding));
    const routine = first === undefined && members.some((binding) => needed.has(binding));
    if (first === undefined && !routine) continue;
    const stem = first?.binding ?? [...members].sort()[0] ?? "";
    const folder =
      first !== undefined ? "tables" : byBinding.get(stem)?.kind === "view" ? "views" : "functions";
    const filing: Filing = { folder, stem, declarations: [], needs: new Map() };
    filings.push(filing);
    for (const binding of members) home.set(binding, filing);
    if (first !== undefined && members.length > 1) for (const item of members) cyclic.add(item);
  }

  // Each declaration after the ones of its own file that it names.
  const order: Node[] = [];
  const seen = new Set<string>();
  const visit = (node: Node): void => {
    if (seen.has(node.binding)) return;
    seen.add(node.binding);
    for (const ref of refsOf(node)) {
      const target = byBinding.get(ref) as Node;
      if (home.get(ref) !== home.get(node.binding)) continue;
      // A SQL body is checked when it is created, so its calls are the ones to keep.
      if (late.has(node.binding) && group.get(ref) === group.get(node.binding)) continue;
      // Beside its table, a function names it in its body callback.
      if (cyclic.has(node.binding) && node.kind === "function" && target.kind !== "function") {
        continue;
      }
      visit(target);
    }
    order.push(node);
  };
  for (const node of nodes) visit(node);

  const placed = new Set<string>();
  const imports = new Map<LaidFile, string[]>();
  const unlinked: { from: string; to: string }[] = [];
  const schema = new Map<string, RenderedDeclaration>();
  const take = (into: Map<LaidFile, string[]>, file: LaidFile, binding: string): void => {
    const held = into.get(file) ?? [];
    if (!held.includes(binding)) into.set(file, [...held, binding]);
  };
  for (const node of order) {
    const own = home.get(node.binding);
    const named = (ref: string): "now" | "later" | "never" => {
      const target = byBinding.get(ref);
      if (target === undefined) return "never";
      if (home.get(ref) !== own || placed.has(ref)) return "now";
      return target.kind === "table" ? "later" : "never";
    };
    const rendered = node.kind === "table" ? node.table : node.routine.render(named);
    for (const ref of refsOf(node)) {
      const state = named(ref);
      if (state === "never") {
        if (!late.has(node.binding)) unlinked.push({ from: node.binding, to: ref });
        continue;
      }
      const file = home.get(ref);
      if (file !== undefined && file !== own) {
        take(own === undefined ? imports : own.needs, file, ref);
      }
    }
    if (own === undefined) schema.set(node.binding, rendered);
    else own.declarations.push(rendered);
    placed.add(node.binding);
  }

  // The schema file lists every function and view, wherever it is declared.
  for (const node of nodes) {
    const file = home.get(node.binding);
    if (file !== undefined && node.kind !== "table") take(imports, file, node.binding);
  }
  // Functions first, with the views they read. The other views follow the triggers.
  const early = new Set<string>();
  const reach = (binding: string): void => {
    const node = byBinding.get(binding);
    if (node === undefined || early.has(binding) || !schema.has(binding)) return;
    early.add(binding);
    for (const ref of refsOf(node)) reach(ref);
  };
  for (const item of functions) reach(item.binding);
  const held = order.filter((node) => schema.has(node.binding));
  return {
    files: filings,
    before: held
      .filter((node) => early.has(node.binding))
      .map((node) => schema.get(node.binding) as RenderedDeclaration),
    after: held
      .filter((node) => !early.has(node.binding))
      .map((node) => schema.get(node.binding) as RenderedDeclaration),
    imports,
    tables: new Map(tables.map((table) => [table.binding, home.get(table.binding) as LaidFile])),
    unlinked,
  };
}

/** Strongly connected groups, each after the groups it names. */
function components(
  nodes: readonly Node[],
  refs: (node: Node) => readonly string[],
): readonly (readonly string[])[] {
  const byBinding = new Map(nodes.map((node) => [node.binding, node]));
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const open = new Set<string>();
  const found: string[][] = [];
  const visit = (node: Node): void => {
    const at = index.size;
    index.set(node.binding, at);
    low.set(node.binding, at);
    stack.push(node.binding);
    open.add(node.binding);
    const lower = (value: number): void => {
      low.set(node.binding, Math.min(low.get(node.binding) ?? at, value));
    };
    for (const ref of refs(node)) {
      if (!index.has(ref)) {
        visit(byBinding.get(ref) as Node);
        lower(low.get(ref) ?? at);
      } else if (open.has(ref)) lower(index.get(ref) ?? at);
    }
    if (low.get(node.binding) !== at) return;
    const group = stack.splice(stack.indexOf(node.binding));
    for (const binding of group) open.delete(binding);
    found.push(group);
  };
  for (const node of nodes) if (!index.has(node.binding)) visit(node);
  return found;
}

/**
 * Joins import lines, one line for each module. A module named once keeps its line as written.
 *
 * @param lines - `import { a, b } from "x";` and `import "x";`
 * @returns The lines, in the order each module was first named
 */
export function mergedImports(lines: readonly string[]): readonly string[] {
  const modules = new Map<string, { readonly lines: Set<string>; readonly names: Set<string> }>();
  for (const line of lines) {
    const match = /^import (?:\{ (.*) \} from )?("[^"]+");$/.exec(line);
    const from = match?.[2] ?? line;
    const held = modules.get(from) ?? { lines: new Set<string>(), names: new Set<string>() };
    modules.set(from, held);
    if (match?.[1] === undefined) continue;
    held.lines.add(line);
    for (const name of match[1].split(", ")) held.names.add(name);
  }
  return [...modules].map(([from, held]) => {
    // A line of any other shape, such as `import type`, is kept as written.
    if (from.startsWith("import ")) return from;
    if (held.names.size === 0) return `import ${from};`;
    const [only, ...more] = held.lines;
    if (only !== undefined && more.length === 0) return only;
    const names = [...held.names].sort(
      (left, right) => rank(left) - rank(right) || by(left, right),
    );
    return `import { ${names.join(", ")} } from ${from};`;
  });
}

/** The order the `okmodel/fn` names are written in. Every other name sorts by itself. */
function rank(name: string): number {
  return ["fn", "trigger", "voidType", "triggerType", "eventTriggerType"].indexOf(name);
}

function by(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}
