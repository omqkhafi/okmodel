/**
 * Loads the catalog compiler when `.catalog` is first read.
 *
 * `import()` is async and a literal `require()` is inlined into the app bundle.
 * `catalog-require.js` calls `createRequire` on that read, so a featureless app never
 * parses the compiler and a consumer typecheck does not import `node:module`. The
 * compiler is also emitted beside `dist/dialects/pg`. A shared chunk looks one
 * directory up. Cloudflare Workers have no `import.meta.url`; `okmodel/pg`'s
 * `workerd` export installs the compilers before `schema()` runs.
 */

import { OkmError } from "../../contracts/error.js";
import type { ExclusionElement } from "../../contracts/catalog/types.js";
import type { Catalog } from "../../contracts/catalog/types.js";
import type { CatalogCompileInput } from "./catalog-draft.js";
import { requireSibling } from "./catalog-require.js";

/** Specifiers tried in order. The first that exists wins. */
const COMPILER = ["./catalog-compile.js", "../dialects/pg/catalog-compile.js"] as const;

/** Same layout for the exclusion checker, which runs at `schema()` only when a table sets it. */
const EXCLUSION = ["./exclusion.js", "../dialects/pg/exclusion.js"] as const;

/** Same layout for the refusals of a feature written as plain data and of a builder that left `t`. Read only on those errors. */
const REFUSAL = ["./feature-refusal.js", "../dialects/pg/feature-refusal.js"] as const;

/** Installed by the Workers entry. Node leaves this empty and loads on demand. */
let installedCompiler: ((input: CatalogCompileInput) => Catalog) | undefined;

/** Installed by the Workers entry. Node leaves this empty and loads on demand. */
let installedExclusion: CompileExclusion | undefined;

/**
 * Installs `compileCatalog` for a runtime that cannot `createRequire`.
 *
 * A later call replaces it. Node does not call this.
 *
 * @param compiler - Function the first `.catalog` read runs
 */
export function installCatalogCompiler(compiler: (input: CatalogCompileInput) => Catalog): void {
  installedCompiler = compiler;
}

/**
 * Installs `compileExclusion` for a runtime that cannot `createRequire`.
 *
 * A later call replaces it. `schema()` calls it only when a table sets `exclusions`.
 *
 * @param compiler - Checker `schema()` runs while it is still building the query model
 */
export function installCompileExclusion(compiler: CompileExclusion): void {
  installedExclusion = compiler;
}

/** Throws the refusal for a feature option written as plain data. */
export type FeatureRefusal = (table: string, option: string, value: unknown) => never;

/** Throws the refusal for `t.composite` or `t.range`. */
export type MovedBuilderRefusal = (builder: "composite" | "range") => never;

/** The refusals `feature-refusal.ts` carries. */
export type FeatureRefusals = {
  readonly refuseFeatureOption: FeatureRefusal;
  readonly refuseMovedBuilder: MovedBuilderRefusal;
};

/** Installed by the Workers entry and by `armCatalog`. Node loads it on the error. */
let installedRefusals: FeatureRefusals | undefined;

/**
 * Installs the refusals for a runtime that cannot `createRequire`.
 *
 * @param refusals - What `schema()` calls when `watch` or `partition` is plain data, and what `t` calls for a builder that moved
 */
export function installFeatureRefusal(refusals: FeatureRefusals): void {
  installedRefusals = refusals;
}

/**
 * One exclusion, as `schema()` calls it.
 *
 * The parameter is structural so this file does not import `exclusion.ts`.
 */
export type CompileExclusion = (
  table: string,
  key: string,
  spec: {
    readonly on: readonly (readonly [unknown, "eq" | "overlaps" | "adjacent"])[];
    readonly where?: unknown;
    readonly deferrable?: "deferred" | "immediate";
    readonly comment?: string;
  },
  columns: ReadonlyMap<string, { readonly sql: string; readonly dataType: string }>,
  tenantKeys: readonly string[],
  path: boolean,
) => {
  readonly elements: readonly ExclusionElement[];
  readonly expression?: string;
  readonly gist: boolean;
};

/**
 * Loads `compileCatalog`.
 *
 * @returns The compiler for one schema's stored descriptors
 */
export function loadCatalogCompiler(): (input: CatalogCompileInput) => Catalog {
  if (installedCompiler !== undefined) return installedCompiler;
  const loaded = loadSibling(COMPILER) as {
    compileCatalog?: (input: CatalogCompileInput) => Catalog;
  };
  if (typeof loaded.compileCatalog !== "function") missing(COMPILER[0]);
  return loaded.compileCatalog;
}

/**
 * Loads `compileExclusion` for a table that declared exclusions.
 *
 * A schema with no exclusions does not call this, so that module stays off the featureless graph.
 *
 * @returns The checker `schema()` runs while it is still building the query model
 */
export function loadCompileExclusion(): CompileExclusion {
  if (installedExclusion !== undefined) return installedExclusion;
  const loaded = loadSibling(EXCLUSION) as { compileExclusion?: CompileExclusion };
  if (typeof loaded.compileExclusion !== "function") missing(EXCLUSION[0]);
  return loaded.compileExclusion;
}

/**
 * Loads the refusals of a feature written as plain data and of a builder that moved.
 *
 * Called only when `schema()` finds `watch` or `partition` that is not the value its function
 * returns, or when `t.composite` or `t.range` is called, so the text is not on the startup graph.
 *
 * @returns The functions that throw the refusals
 * A single-file bundle that did not call `armCatalog()` has no such file. Its refusal of a feature
 * option is {@link bareRefusals}: the same code and the import to add, without the long text, so
 * the old form is never reported as a missing compiler.
 */
export function loadFeatureRefusal(): FeatureRefusals {
  if (installedRefusals !== undefined) return installedRefusals;
  try {
    const loaded = loadSibling(REFUSAL) as Partial<FeatureRefusals>;
    if (
      typeof loaded.refuseFeatureOption !== "function" ||
      typeof loaded.refuseMovedBuilder !== "function"
    ) {
      missing(REFUSAL[0]);
    }
    return loaded as FeatureRefusals;
  } catch (error) {
    if (error instanceof OkmError && error.code === "OKM1020") return bareRefusals(error);
    throw error;
  }
}

/**
 * The refusals a bundle without the refusal module can still give.
 *
 * `watch` and `partition` get OKM1948 naming the import. Anything else is the missing-module
 * error the load raised.
 *
 * @param absent - The OKM1020 the load raised
 * @returns Refusals that throw OKM1948 for a feature option and `absent` for the rest
 */
function bareRefusals(absent: OkmError): FeatureRefusals {
  return {
    refuseFeatureOption: (table, option) => {
      if (option !== "watch" && option !== "partition") throw absent;
      throw new OkmError(
        "OKM1948",
        `Table ${table}: \`${option}\` must be the value \`${option}()\` returns; import \`${option}\` from "okmodel/pg/${option}" and call it.`,
        {
          fix: {
            summary: `Import ${option} from "okmodel/pg/${option}" and write \`${option}: ${option}(...)\`.`,
          },
        },
      );
    },
    refuseMovedBuilder: () => {
      throw absent;
    },
  };
}

/**
 * Loads a sibling module, or names the bundle fix when the file is absent.
 *
 * `createRequire` looks beside this file. A single-file bundle has no sibling,
 * so the load is `MODULE_NOT_FOUND`. {@link import("./catalog-arm.js").armCatalog}
 * installs the compilers before that read.
 *
 * @param specifiers - Paths tried in order
 * @returns The loaded module
 */
function loadSibling(specifiers: readonly string[]): object {
  try {
    return requireSibling(specifiers);
  } catch (error) {
    if (!absentModule(error)) throw error;
    throw new OkmError("OKM1020", "Catalog compiler is not in this bundle.", {
      cause: error,
      fix: { summary: "Run okm help OKM1020." },
    });
  }
}

/**
 * Whether `error` is a missing sibling, not a bug inside the compiler.
 *
 * @param error - Caught value
 * @returns `true` when the module file is absent
 */
function absentModule(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = Reflect.get(error, "code");
  if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") return true;
  const message = error instanceof Error ? error.message : "";
  return message.includes("Cannot find module") || message.includes("Cannot find package");
}

function missing(specifier: string): never {
  throw new OkmError("OKM1020", `Catalog compiler ${specifier} is not in this build.`, {
    fix: { summary: "Run okm help OKM1020." },
  });
}
