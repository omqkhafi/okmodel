import { parseSync, Visitor, type Expression } from "oxc-parser";

/** One module reference found in a source file. */
export type ImportEdge = {
  readonly specifier: string;
  /** `import("x")`. A static `import`, `export ... from`, and bare `import "x"` are not dynamic. */
  readonly dynamic: boolean;
  /** Erased by the compiler: `import type`, `export type`, or only `type` specifiers. */
  readonly typeOnly: boolean;
  /** Imported names, `default` for a default import, `*` for a namespace or `export *`. */
  readonly symbols: readonly string[];
};

/**
 * Every module reference in a file, in source order, one entry per statement.
 *
 * String literals and comments that look like imports are not references.
 * A non-literal dynamic import has no specifier, so it is skipped.
 *
 * @param source - File text
 * @param filename - Name for parse errors; the extension picks the dialect
 * @returns The references, repeats included
 */
export function importEdges(source: string, filename = "module.ts"): readonly ImportEdge[] {
  const text = source.startsWith("#!") ? source.slice(source.indexOf("\n") + 1) : source;
  const parsed = parseSync(filename, text, { lang: "ts", sourceType: "module" });
  const failure = parsed.errors[0];
  if (failure !== undefined) {
    throw new Error(`${filename}: ${failure.message}`);
  }

  const edges: ImportEdge[] = [];
  const visitor = new Visitor({
    ImportDeclaration(node) {
      const kinds = node.specifiers.map(
        (item) => item.type === "ImportSpecifier" && item.importKind === "type",
      );
      edges.push({
        specifier: node.source.value,
        dynamic: false,
        typeOnly: node.importKind === "type" || (kinds.length > 0 && kinds.every(Boolean)),
        symbols: node.specifiers.map((item) => {
          if (item.type === "ImportDefaultSpecifier") return "default";
          if (item.type === "ImportNamespaceSpecifier") return "*";
          return item.imported.type === "Identifier"
            ? item.imported.name
            : String(item.imported.value);
        }),
      });
    },
    ExportNamedDeclaration(node) {
      if (node.source === null) return;
      const kinds = node.specifiers.map((item) => item.exportKind === "type");
      edges.push({
        specifier: node.source.value,
        dynamic: false,
        typeOnly: node.exportKind === "type" || (kinds.length > 0 && kinds.every(Boolean)),
        symbols: node.specifiers.map((item) =>
          item.local.type === "Identifier" ? item.local.name : String(item.local.value),
        ),
      });
    },
    ExportAllDeclaration(node) {
      edges.push({
        specifier: node.source.value,
        dynamic: false,
        typeOnly: node.exportKind === "type",
        symbols: ["*"],
      });
    },
    ImportExpression(node) {
      const specifier = stringLiteral(node.source);
      if (specifier !== undefined) {
        edges.push({ specifier, dynamic: true, typeOnly: false, symbols: [] });
      }
    },
  });
  visitor.visit(parsed.program);
  return edges;
}

/**
 * Module specifiers from the Oxc AST, including type-only imports and dynamic `import()`.
 *
 * String literals and comments that look like imports are not specifiers.
 * A non-literal dynamic import has no static specifier, so it is skipped.
 */
export function moduleSpecifiers(source: string, filename = "module.ts"): readonly string[] {
  return [...new Set(importEdges(source, filename).map((edge) => edge.specifier))];
}

function stringLiteral(expression: Expression): string | undefined {
  if (expression.type === "Literal" && typeof expression.value === "string") {
    return expression.value;
  }
  return undefined;
}
