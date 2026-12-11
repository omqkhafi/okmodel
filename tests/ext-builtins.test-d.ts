/**
 * Exported surface of each generated pack.
 */

import { expectTypeOf } from "expect-type";

import type { Fuzzystrmatch } from "../src/dialects/pg/ext/fuzzystrmatch.js";
import type { Hstore } from "../src/dialects/pg/ext/hstore.js";
import type { Ltree } from "../src/dialects/pg/ext/ltree.js";
import type { Pgcrypto } from "../src/dialects/pg/ext/pgcrypto.js";
import type { Unaccent } from "../src/dialects/pg/ext/unaccent.js";
import { fuzzystrmatch } from "../src/dialects/pg/ext/fuzzystrmatch.js";
import { hstore } from "../src/dialects/pg/ext/hstore.js";
import { ltree } from "../src/dialects/pg/ext/ltree.js";
import { pgcrypto } from "../src/dialects/pg/ext/pgcrypto.js";
import { unaccent } from "../src/dialects/pg/ext/unaccent.js";
import type { Fragment } from "../src/dialects/pg/ops/fragment.js";

expectTypeOf(unaccent).returns.toEqualTypeOf<Unaccent>();
expectTypeOf<Parameters<Unaccent["unaccent"]>>().toEqualTypeOf<[value: string]>();
expectTypeOf<ReturnType<Unaccent["unaccent"]>>().toEqualTypeOf<Fragment>();

expectTypeOf(hstore).returns.toEqualTypeOf<Hstore>();
expectTypeOf<Parameters<Hstore["hasKey"]>>().toEqualTypeOf<[value: string]>();
expectTypeOf<Hstore["ops"]["gin"]>().toEqualTypeOf<"gin_hstore_ops">();
expectTypeOf<Hstore["ops"]["gist"]>().toEqualTypeOf<"gist_hstore_ops">();

expectTypeOf(ltree).returns.toEqualTypeOf<Ltree>();
expectTypeOf<Parameters<Ltree["ancestorOf"]>>().toEqualTypeOf<[value: string]>();
expectTypeOf<ReturnType<Ltree["descendantOf"]>>().toEqualTypeOf<Fragment>();
expectTypeOf<Ltree["ops"]["gist"]>().toEqualTypeOf<"gist_ltree_ops">();

expectTypeOf(fuzzystrmatch).returns.toEqualTypeOf<Fuzzystrmatch>();
expectTypeOf<Parameters<Fuzzystrmatch["levenshtein"]>>().toEqualTypeOf<
  [value: string, distance: number]
>();
expectTypeOf<ReturnType<Fuzzystrmatch["daitchMokotoff"]>>().toEqualTypeOf<Fragment>();

expectTypeOf(pgcrypto).returns.toEqualTypeOf<Pgcrypto>();
expectTypeOf<Parameters<Pgcrypto["digest"]>>().toEqualTypeOf<[algorithm: string, hex: string]>();
expectTypeOf<ReturnType<Pgcrypto["fipsMode"]>>().toEqualTypeOf<Fragment>();
