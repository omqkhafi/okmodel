/**
 * What `schema({ session })` takes from `sessionSettings()`.
 *
 * A signed session context needs functions and a key table in the database. `schema()` only asks
 * the value for them, so a schema with no session loads nothing of `okmodel/session`.
 */

import type { CatalogObject } from "../../contracts/catalog/types.js";

/** What a session context adds to the catalog. */
export type SessionContribution = {
  /** The tenant key type, when the schema's tenancy is row-level security. */
  readonly tenant?: "uuid" | "text" | "integer" | "bigint";
  /** Catalog objects collected so far. The session appends its own. */
  readonly objects: CatalogObject[];
};

/** The value `sessionSettings()` returns, as `schema()` reads it. */
export type SchemaSession = {
  /** Present when the context is signed. */
  readonly signed?: object;
  /** Appends the verifier, the getters, and the key table. Nothing when not signed. */
  contribute(input: SessionContribution): void;
  /** The key rows apply stores. Throws OKM1709 for a bad list. Present when signed. */
  readonly keys?: () => readonly {
    readonly kid: string;
    readonly ikey: Uint8Array;
    readonly okey: Uint8Array;
  }[];
};
