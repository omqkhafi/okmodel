/**
 * Programmatic schema API (D26, D284).
 *
 * `describe` turns a `schema()` result into JSON. `buildCatalog` reads that
 * JSON back into the catalog tooling already plans. Codecs and client
 * generators stay on the schema. They are functions, and the catalog hash
 * does not include them.
 */

import { catalogError } from "../../contracts/error.js";
import { canonicalJson, type Json } from "../../contracts/catalog/json.js";
import {
  catalogHash,
  parseCatalog,
  serializeCatalog,
  settleChecks,
  startupHash,
} from "../../contracts/catalog/document.js";
import type { Catalog } from "../../contracts/catalog/types.js";
import { sealGenerated } from "../../dialects/pg/generated-print.js";
import {
  isPostgresMajor,
  minPostgresDefinition,
  type PostgresMajor,
} from "../../dialects/pg/floor.js";
import { emulationOf } from "../capabilities/check.js";
import { POSTGRES_FEATURES } from "../capabilities/postgres.js";
import type { EmulatedNote } from "../capabilities/types.js";
import { featuresUsed } from "../capabilities/used.js";
import { LOGICAL_FORMAT, type LogicalIdentity } from "./export.js";
import { factsOf, type FactsSource, type TableFacts } from "./schema-facts.js";
import {
  assertNotEnforcedDeclared,
  assertVirtualDeclared,
  declaredFloor,
  requiredExtensions,
  schemaMinPostgres,
  type RequiredExtension,
} from "./requirements.js";

/**
 * Namespace `schema()` compiles.
 *
 * `defineConfig({ namespace })` places a catalog after that. Placement is
 * physical, so it is not part of {@link LogicalIdentity}.
 */
const LOGICAL_NAMESPACE = "public";

/**
 * What a schema needs from one dialect.
 *
 * `minVersion.postgres` is {@link SchemaDescription.minPostgres}. `extensions`
 * is the same list as {@link SchemaDescription.extensions}. `features` is
 * recomputed from the catalog. `emulated` is empty when every used feature
 * is native.
 */
export type SchemaRequirements = {
  readonly minVersion: { readonly postgres: PostgresMajor };
  readonly extensions: readonly RequiredExtension[];
  readonly features: readonly string[];
  readonly emulated: readonly EmulatedNote[];
};

/**
 * JSON description of one schema.
 *
 * `logical` names the schema. It is not the catalog hash. `catalog` is the
 * catalog document: no functions, and object keys in sorted order.
 * `minPostgres` is the lowest major that supports every feature the schema
 * uses. `extensions` lists each required extension and why it is needed.
 * `catalogHash` and `startupHash` are the two hashes of that catalog, with
 * every generated expression printed as `connect()` and `okm migrate` print it.
 */
export type SchemaDescription = {
  readonly logical: LogicalIdentity;
  readonly catalog: Catalog;
  /**
   * The catalog hash: SHA-256 of the catalog document, lowercase hex.
   *
   * The hash `connect()` computes from the schema. It equals `startupHash`
   * unless the catalog carries roles, grants, default privileges, or an
   * owner other than `managed`, which a `schema()` value never does.
   */
  readonly catalogHash: string;
  /**
   * The hash `okm_meta` and `okm_history` store: {@link catalogHash} of the startup
   * copy, which has no roles, grants, or default privileges and writes every
   * owner back to `managed`. After `okm migrate` applies this schema,
   * `okm_meta.catalog_hash` equals it. A startup check compares it with that column.
   */
  readonly startupHash: string;
  /**
   * Per table and column: hidden, guarded, sensitive, has a default, the time
   * mode, and the issue keys validation can report. These are not in the
   * catalog. The catalog hash does not change with them.
   */
  readonly boundary: Readonly<Record<string, TableFacts>>;
  readonly minPostgres: PostgresMajor;
  readonly extensions: readonly RequiredExtension[];
  readonly requirements: SchemaRequirements;
};

export type { RequiredExtension };
export type { ColumnFacts, TableFacts } from "./schema-facts.js";

/**
 * Describes a schema as JSON.
 *
 * The logical identity is `public`. Placing the same catalog into another
 * namespace does not change it. The catalog document keeps the namespaces
 * the catalog already has, so the catalog hash still changes with placement.
 *
 * @param schema - A `schema()` result, a prior {@link SchemaDescription}, or any
 *   value that carries its catalog (and optionally a numeric `minPostgres`).
 *   A description keeps `minPostgres` and does not keep `requires`, so
 *   `describe(describe(schema))` keeps a declared floor. `describe({ catalog })`
 *   does not: a floor no feature implies falls back to the project floor.
 *   `uuidv7()` is in the catalog, so that call still reports 18.
 *   A carried `minPostgres` below 15, or not an integer, is OKM1020. An omitted floor still falls back.
 *   A schema value also gives {@link SchemaDescription.boundary}. A description keeps it,
 *   and keeps `catalogHash` and `startupHash`.
 * @returns A description `JSON.stringify` can store
 */
export function describe(
  schema: FactsSource & {
    readonly catalog: Catalog;
    readonly requires?: { readonly postgres?: string } | undefined;
    readonly minPostgres?: unknown;
    readonly tenancy?: { readonly strategy?: string } | undefined;
    readonly requirements?: { readonly features?: readonly string[] } | undefined;
    readonly catalogHash?: string | undefined;
    readonly startupHash?: string | undefined;
  },
): SchemaDescription {
  const source = schemaCatalog(schema);
  assertNotEnforcedDeclared(source, schema.requires?.postgres);
  assertVirtualDeclared(source, schema.requires?.postgres);
  // A wrapper of the same objects, so the text with its held expressions is not cached on the
  // schema's own catalog, where a later print and hash of that object would read it.
  const document = JSON.parse(
    serializeCatalog({ version: source.version, objects: source.objects }),
  ) as Json;
  const computed = schemaMinPostgres(source, declaredFloor(schema.requires));
  const carried = schema.minPostgres;
  if (carried !== undefined && !isPostgresMajor(carried)) {
    catalogError("OKM1020", minPostgresDefinition());
  }
  const floor = isPostgresMajor(carried)
    ? (Math.max(carried, computed) as PostgresMajor)
    : computed;
  const extensions = requiredExtensions(source);
  const features = withColumnTenancy(featuresUsed(source), schema);
  const requirements: SchemaRequirements = {
    emulated: emulationOf(features, POSTGRES_FEATURES),
    extensions,
    features,
    minVersion: { postgres: floor },
  };
  const hashes = carriedHashes(schema) ?? hashesOf(source);
  const text = canonicalJson({
    boundary: factsOf(schema),
    catalog: document,
    catalogHash: hashes.catalogHash,
    extensions,
    logical: {
      format: LOGICAL_FORMAT,
      name: LOGICAL_NAMESPACE,
      namespace: LOGICAL_NAMESPACE,
    },
    minPostgres: floor,
    requirements,
    startupHash: hashes.startupHash,
  });
  return JSON.parse(text) as SchemaDescription;
}

type Hashes = { readonly catalogHash: string; readonly startupHash: string };

/**
 * Hashes the catalog the way `connect()` and `okm migrate` do.
 *
 * A generated expression written with a helper is held in this process until it is
 * printed, and both commands print it before they hash. The hash is of a copy that
 * is printed, so the schema's own catalog and the `catalog` field keep the held text.
 * A catalog with no generated column is hashed as it is.
 *
 * @param source - The catalog {@link describe} reads
 * @returns Both hashes
 */
function hashesOf(source: Catalog): Hashes {
  const printed = source.objects.some(
    (object) => object.kind === "column" && object.definition.generated !== undefined,
  )
    ? structuredClone(source)
    : source;
  if (printed !== source) sealGenerated(printed);
  return { catalogHash: catalogHash(printed), startupHash: startupHash(printed) };
}

/**
 * The hashes a description already carries.
 *
 * A description read back from JSON may name a held expression of another process,
 * which cannot be printed here, so `describe(description)` keeps its hashes as it keeps
 * its `minPostgres`.
 *
 * @param schema - Caller value
 * @returns Both hashes, or `undefined` when the value does not carry them
 */
function carriedHashes(schema: object): Hashes | undefined {
  const { catalogHash: catalog, startupHash: startup } = schema as Partial<Hashes>;
  return typeof catalog === "string" && typeof startup === "string"
    ? { catalogHash: catalog, startupHash: startup }
    : undefined;
}

/**
 * Builds the catalog from a description.
 *
 * `JSON.parse(JSON.stringify(describe(schema)))` is a valid argument. The
 * result has the same catalog hash as `schema.catalog`.
 *
 * @param description - Description from {@link describe}, including one read back from JSON
 * @returns The catalog `okm` plans
 */
export function buildCatalog(description: SchemaDescription): Catalog {
  if (description === null || typeof description !== "object" || !("catalog" in description)) {
    catalogError("OKM1027", "Catalog document is not an object.");
  }
  const body: unknown = description.catalog;
  if (body === null || typeof body !== "object") {
    catalogError("OKM1027", "Catalog document is not an object.");
  }
  return parseCatalog(JSON.stringify(body));
}

/**
 * Keeps `tenancy.column` when the schema uses column tenancy.
 *
 * The strategy is not a catalog object, so a catalog-only describe does not
 * invent the feature. A description that already lists it keeps it.
 *
 * @param features - Features read from the catalog
 * @param schema - Caller value, a schema result or a previous description
 * @returns The feature list, sorted when the feature was added
 */
function withColumnTenancy(
  features: readonly string[],
  schema: {
    readonly tenancy?: { readonly strategy?: string } | undefined;
    readonly requirements?: { readonly features?: readonly string[] } | undefined;
  },
): readonly string[] {
  const column =
    schema.tenancy?.strategy === "column" ||
    schema.requirements?.features?.includes("tenancy.column") === true;
  if (!column || features.includes("tenancy.column")) return features;
  return [...features, "tenancy.column"].sort();
}

/**
 * Reads the catalog a caller passed to {@link describe}.
 *
 * @param schema - Claimed schema result
 * @returns Its catalog
 */
function schemaCatalog(schema: { readonly catalog: Catalog }): Catalog {
  if (schema === null || typeof schema !== "object") {
    catalogError("OKM1020", "describe() needs the schema() result.");
  }
  const catalog: unknown = schema.catalog;
  if (typeof catalog !== "object" || catalog === null || !("objects" in catalog)) {
    catalogError("OKM1020", "describe() needs the schema() result.");
  }
  return settleChecks(catalog as Catalog);
}
