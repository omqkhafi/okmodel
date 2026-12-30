/**
 * Series options a column carries until `schema()` reads them.
 *
 * SQL, triggers, and checks stay out of this file. `okmodel/seq` installs the compiler.
 */

import type { SeriesDraft } from "./series-counter.js";
import type {
  CatalogObject,
  ObjectIdentity,
  ObjectRef,
  Provenance,
  SeriesDefinition,
} from "../../contracts/catalog/types.js";

export type { SeriesDraft, SeriesResetDraft } from "./series-counter.js";
export { counterSeries, viaSeries } from "./series-counter.js";

/** Turns a series draft into catalog objects. Installed by `okmodel/seq`. */
export type SeriesCompiler = (input: {
  readonly tableName: string;
  readonly sqlName: string;
  readonly columnSql: string;
  readonly column: { readonly state: object };
  readonly draft: SeriesDraft;
  readonly options: object | undefined;
  readonly namespace: ObjectRef["namespace"];
  readonly provenance: Provenance;
  readonly parent: ObjectRef;
  readonly columnProvenance: Provenance;
  readonly columns: ReadonlyMap<string, { readonly sqlName: string; readonly dataType: string }>;
  readonly handles: Readonly<Record<string, { readonly name: string }>>;
  readonly objects: CatalogObject[];
  /** Emits the column with `set` added to its state. The declared state is left as it was. */
  finish(
    set: { readonly defaultSql?: string; readonly series?: SeriesDefinition },
    dependencies?: readonly ObjectIdentity[],
  ): void;
}) => void;

let compiler: SeriesCompiler | undefined;

/**
 * Installs the series compiler. A later call replaces it.
 *
 * @param next - Compiler `schema()` runs when a column carries a series
 */
export function installSeriesCompiler(next: SeriesCompiler): void {
  compiler = next;
}

/**
 * Reads the installed compiler.
 *
 * @returns The compiler, or `undefined` when `okmodel/seq` was not imported
 */
export function readSeriesCompiler(): SeriesCompiler | undefined {
  return compiler;
}
