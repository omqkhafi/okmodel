/**
 * Postgres dialect object the planner calls.
 *
 * SQL lowering lives in `src/dialects/pg/lower.ts`. Feature questions
 * read the Postgres registry through this object, so the planner does
 * not import the registry.
 */

import type { DdlDialect, DdlSupport } from "../../dialects/ddl.js";
import { caseName } from "../../dialects/pg/casing.js";
import { sealGenerated } from "../../dialects/pg/generated-print.js";
import { lowerPostgres } from "../../dialects/pg/lower.js";
import { castsInHome, typeHome } from "../../dialects/pg/type-home.js";
import { typeChangeKeepsStorage } from "../../dialects/pg/type-change.js";
import {
  childName,
  conversionBlockers,
  conversionCovers,
  partitionChange,
} from "../../dialects/pg/partition-compile.js";
import { assertSupported } from "../capabilities/check.js";
import { POSTGRES_FEATURES, type PostgresFeature } from "../capabilities/postgres.js";
import { featuresUsed } from "../capabilities/used.js";

/**
 * Support for one registry key.
 *
 * @param feature - Dotted name
 * @returns The Postgres support, or `undefined` when the table has no such key
 */
function postgresSupport(feature: string): DdlSupport | undefined {
  if (!isPostgresFeature(feature)) return undefined;
  return POSTGRES_FEATURES[feature].support;
}

function isPostgresFeature(feature: string): feature is PostgresFeature {
  return Object.hasOwn(POSTGRES_FEATURES, feature);
}

/**
 * Postgres lowering and its feature registry.
 *
 * `refuseUnsupported` throws OKM1860 when the registry marks a key refused.
 * The Postgres table has no refused entries.
 */
export const postgresDialect: DdlDialect = {
  name: "postgres",
  support: postgresSupport,
  featuresUsed,
  prepare: sealGenerated,
  refuseUnsupported(features) {
    return assertSupported(features, POSTGRES_FEATURES, "postgres");
  },
  lower: lowerPostgres,
  sameCasing(from, to) {
    return (
      caseName("snake", from) === to ||
      caseName("camel", from) === to ||
      caseName("snake", to) === from ||
      caseName("camel", to) === from
    );
  },
  typeHome,
  qualifyCasts: castsInHome,
  keepsStorage: typeChangeKeepsStorage,
  partitionChange,
  partitionBlockers: conversionBlockers,
  partitionCovers: conversionCovers,
  partitionChildName: childName,
};
