/**
 * Programmatic schema API (D26, D284).
 *
 * `describe` turns a `schema()` result into JSON. `buildCatalog` reads that
 * JSON back into the catalog tooling already plans. Codecs and client
 * generators stay on the schema. They are functions, and the catalog hash
 * does not include them.
 */

import { OkmError, catalogError } from "../../contracts/error.js";
import { closedKeys } from "../../contracts/option.js";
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
  MIN_POSTGRES_FIX,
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

/** What {@link describe} reads off a `schema()` value. */
type SchemaValue = FactsSource & {
  readonly catalog: Catalog;
  readonly tables: readonly unknown[];
  readonly requires?: { readonly postgres?: string } | undefined;
  readonly tenancy?: { readonly strategy?: string } | undefined;
  readonly requirements?: { readonly features?: readonly string[] } | undefined;
};

/** A floor above the one the schema's features already require. */
type DescribeOptions = {
  /** Lowest major to report. A feature that needs a later major still wins. */
  readonly minPostgres?: PostgresMajor;
};

/** The fix for a value that is not a `schema()` result. */
const DESCRIBE_FIX = "Pass the value schema() returns. Load stored JSON with buildCatalog().";

/**
 * Describes a schema as JSON.
 *
 * The logical identity is `public`. Placing the same catalog into another
 * namespace does not change it. The catalog document keeps the namespaces
 * the catalog already has, so the catalog hash still changes with placement.
 * The hashes are always recomputed. Stored JSON is loaded with {@link buildCatalog}.
 *
 * @param schema - A `schema()` result. `{ catalog }`, an earlier description, and an object that
 *   carries `catalogHash` and `startupHash` are OKM1120.
 * @param options - `{ minPostgres }` raises the reported floor. Omitted, the floor is the schema's.
 * @returns A description `JSON.stringify` can store
 */
export function describe(schema: SchemaValue, options?: DescribeOptions): SchemaDescription {
  const value = assertSchema(schema);
  const source = schemaCatalog(value);
  assertNotEnforcedDeclared(source, value.requires?.postgres);
  assertVirtualDeclared(source, value.requires?.postgres);
  // A wrapper of the same objects, so the text with its held expressions is not cached on the
  // schema's own catalog, where a later print and hash of that object would read it.
  const document = JSON.parse(
    serializeCatalog({ version: source.version, objects: source.objects }),
  ) as Json;
  const computed = schemaMinPostgres(source, declaredFloor(value.requires));
  const asked = readMinPostgres(options);
  const floor = asked === undefined ? computed : (Math.max(asked, computed) as PostgresMajor);
  const extensions = requiredExtensions(source);
  const features = withColumnTenancy(featuresUsed(source), value);
  const requirements: SchemaRequirements = {
    emulated: emulationOf(features, POSTGRES_FEATURES),
    extensions,
    features,
    minVersion: { postgres: floor },
  };
  const hashes = hashesOf(source);
  const text = canonicalJson({
    boundary: factsOf(value),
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

/**
 * Refuses a value that is not a `schema()` result.
 *
 * An object that already carries both hashes is the old description form.
 * `{ catalog }` is the old catalog form. Neither is hashed as given.
 *
 * @param schema - Caller value
 * @returns The same value, narrowed
 */
function assertSchema(schema: unknown): SchemaValue {
  if (schema === null || typeof schema !== "object") {
    throw new OkmError("OKM1120", "describe() takes a schema() value.", {
      fix: { summary: DESCRIBE_FIX },
    });
  }
  const record = schema as Record<string, unknown>;
  if (typeof record.catalogHash === "string" && typeof record.startupHash === "string") {
    throw new OkmError("OKM1120", "describe() does not read stored hashes.", {
      fix: { summary: DESCRIBE_FIX },
    });
  }
  const catalog = record.catalog;
  if (
    !Array.isArray(record.tables) ||
    catalog === null ||
    typeof catalog !== "object" ||
    !("objects" in catalog)
  ) {
    throw new OkmError("OKM1120", "describe() takes a schema() value.", {
      fix: { summary: DESCRIBE_FIX },
    });
  }
  return schema as SchemaValue;
}

/**
 * The floor `{ minPostgres }` names, when the caller passed one.
 *
 * @param options - The second argument, or omitted
 * @returns The major, or `undefined` when the schema's own floor is enough
 */
function readMinPostgres(options: DescribeOptions | undefined): PostgresMajor | undefined {
  if (options === undefined) return undefined;
  closedKeys("describe()", options, ["minPostgres"]);
  const asked = options.minPostgres;
  if (asked === undefined) return undefined;
  if (!isPostgresMajor(asked)) {
    throw new OkmError("OKM1120", minPostgresDefinition(), {
      fix: { summary: MIN_POSTGRES_FIX },
    });
  }
  return asked;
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
 * Builds the catalog from stored JSON.
 *
 * This is the way to load a description `describe()` wrote. `describe()` does
 * not read that JSON: pass `JSON.parse(stored)` here. The result has the same
 * catalog hash as `schema.catalog`.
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
 * The strategy is not a catalog object. `describe` reads it from the schema value.
 *
 * @param features - Features read from the catalog
 * @param schema - The `schema()` result
 * @returns The feature list, sorted when the feature was added
 */
function withColumnTenancy(
  features: readonly string[],
  schema: {
    readonly tenancy?: { readonly strategy?: string } | undefined;
  },
): readonly string[] {
  const column = schema.tenancy?.strategy === "column";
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
