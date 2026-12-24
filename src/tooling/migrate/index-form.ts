/**
 * One catalog form for a gin or gist column index.
 *
 * An older catalog stored `using gin ("title" gin_trgm_ops)` as `expression`.
 * The builder stores `method` and `elements`. Planning treats those as the
 * same index. A real expression, and an hnsw or ivfflat tail, stay as written.
 * Introspection returns the builder's form itself, so this reads only catalogs
 * stored or written with the tail.
 *
 * decision:schema-and-ddl-one-spelling
 */

import type { IndexDefinition, IndexElement } from "../../contracts/catalog/types.js";

/**
 * Rewrites a gin or gist column-key tail into `method` and `elements`.
 *
 * @param definition - Index definition from either catalog
 * @returns The same definition, or the column-key form
 */
/**
 * Operator classes Postgres marks as the default for that type and method.
 * Introspection omits them. Naming one in the schema is the same index.
 */
const DEFAULT_OPCLASS = new Set(["gin_hstore_ops", "gist_hstore_ops", "gist_ltree_ops"]);

export function canonicalIndexDefinition(definition: IndexDefinition): IndexDefinition {
  return withoutDefaultOpclass(fromExpression(definition));
}

function fromExpression(definition: IndexDefinition): IndexDefinition {
  if (definition.method !== undefined || definition.elements !== undefined) return definition;
  const expression = definition.expression;
  if (expression === undefined) return definition;
  const parsed = parseColumnTail(expression);
  if (parsed === undefined || !sameColumns(parsed.columns, definition.columns)) return definition;
  const { expression: _expression, ...rest } = definition;
  return {
    ...rest,
    method: parsed.method,
    ...(parsed.elements !== undefined ? { elements: parsed.elements } : {}),
  };
}

function withoutDefaultOpclass(definition: IndexDefinition): IndexDefinition {
  if (definition.elements === undefined) return definition;
  const elements: IndexElement[] = definition.elements.map((element) => {
    if (element.opclass === undefined || !DEFAULT_OPCLASS.has(element.opclass)) return element;
    const { opclass: _opclass, ...rest } = element;
    return rest;
  });
  const marked = elements.some(
    (element) =>
      element.opclass !== undefined || element.order !== undefined || element.nulls !== undefined,
  );
  if (!marked) {
    const { elements: _elements, ...rest } = definition;
    return rest;
  }
  return { ...definition, elements };
}

function parseColumnTail(expression: string):
  | {
      readonly method: "gin" | "gist";
      readonly columns: readonly string[];
      readonly elements?: readonly IndexElement[];
    }
  | undefined {
  const match = /^\s*using\s+(gin|gist)\s*\(/i.exec(expression);
  const methodName = match?.[1]?.toLowerCase();
  if (match === null || (methodName !== "gin" && methodName !== "gist")) return undefined;
  const open = match[0].length - 1;
  const end = closeParen(expression, open);
  if (end < 0 || expression.slice(end + 1).trim().length > 0) return undefined;
  const parts = splitComma(expression.slice(open + 1, end));
  if (parts.length === 0) return undefined;
  const columns: string[] = [];
  const elements: IndexElement[] = [];
  let marked = false;
  for (const part of parts) {
    const piece = parsePiece(part.trim());
    if (piece?.column === undefined) return undefined;
    columns.push(piece.column);
    if (piece.opclass !== undefined || piece.order !== undefined || piece.nulls !== undefined) {
      marked = true;
    }
    elements.push(piece);
  }
  return { method: methodName, columns, ...(marked ? { elements } : {}) };
}

function parsePiece(text: string): IndexElement | undefined {
  if (text.length === 0 || text.startsWith("(")) return undefined;
  let index = 0;
  const column = readIdent(text, index);
  if (column === undefined) return undefined;
  index = skipSpace(text, column.next);
  const element: { column: string; opclass?: string; order?: "desc"; nulls?: "first" | "last" } = {
    column: column.name,
  };
  if (
    index < text.length &&
    !wordAt(text, index, "asc") &&
    !wordAt(text, index, "desc") &&
    !wordAt(text, index, "nulls")
  ) {
    const opclass = readIdent(text, index);
    if (opclass === undefined) return undefined;
    element.opclass = opclass.name;
    index = skipSpace(text, opclass.next);
  }
  if (wordAt(text, index, "desc")) {
    element.order = "desc";
    index = skipSpace(text, index + 4);
  } else if (wordAt(text, index, "asc")) {
    index = skipSpace(text, index + 3);
  }
  if (wordAt(text, index, "nulls")) {
    index = skipSpace(text, index + 5);
    if (wordAt(text, index, "first")) {
      element.nulls = "first";
      index = skipSpace(text, index + 5);
    } else if (wordAt(text, index, "last")) {
      element.nulls = "last";
      index = skipSpace(text, index + 4);
    } else return undefined;
  }
  if (index < text.length) return undefined;
  return element;
}

function readIdent(
  text: string,
  index: number,
): { readonly name: string; readonly next: number } | undefined {
  if (text[index] === '"') {
    let name = "";
    let cursor = index + 1;
    while (cursor < text.length) {
      const char = text[cursor];
      if (char === '"') {
        if (text[cursor + 1] === '"') {
          name += '"';
          cursor += 2;
          continue;
        }
        return { name, next: cursor + 1 };
      }
      name += char ?? "";
      cursor += 1;
    }
    return undefined;
  }
  const match = /^[A-Za-z_][\w$]*/.exec(text.slice(index));
  if (match === null) return undefined;
  return { name: match[0].toLowerCase(), next: index + match[0].length };
}

function closeParen(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function splitComma(body: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote = false;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (quote) {
      if (char === '"') quote = body[index + 1] === '"' ? ((index += 1), true) : false;
      continue;
    }
    if (char === '"') quote = true;
    else if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(body.slice(start, index));
      start = index + 1;
    }
  }
  const last = body.slice(start).trim();
  if (last.length > 0) parts.push(body.slice(start));
  return parts;
}

function skipSpace(text: string, index: number): number {
  let cursor = index;
  while (text[cursor] === " " || text[cursor] === "\n" || text[cursor] === "\t") cursor += 1;
  return cursor;
}

function wordAt(text: string, index: number, word: string): boolean {
  if (text.slice(index, index + word.length).toLowerCase() !== word) return false;
  const next = text[index + word.length];
  return next === undefined || !/[A-Za-z0-9_]/.test(next);
}

function sameColumns(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}
