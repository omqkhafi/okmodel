/**
 * Types `okmodel/validate` adds to a table handle.
 *
 * Nothing here exists at runtime. `index.ts` merges these members into
 * `TableExtras` with a module augmentation, so a program that never imports
 * `okmodel/validate` does not see them and does not pay for them.
 */

import type { ValidationIssue } from "../../contracts/error.js";
import type { InputMark } from "../../contracts/rows.js";
import type { QuerySchema } from "../../dialects/pg/model.js";
import type { FilterSpec } from "../../dialects/pg/table.js";
import type { InsertOf, OptionalInsert, RequiredInsert, UpdateOf } from "../types.js";

/**
 * Reads one stored `validation` option: a boolean or `{ enabled, onRead, style }`.
 *
 * An object without `enabled` is on, as it is at runtime.
 *
 * @typeParam V - The option as the caller wrote it, or `undefined`
 */
type Enabled<V> = V extends true
  ? true
  : V extends { readonly enabled: infer E }
    ? E extends true
      ? true
      : false
    : V extends object
      ? true
      : false;

/** A schema as the validators read it: its tables by name. */
export type Named = { readonly "~byName": object };

/** The `validation` option a table's own `options` carry, or `never` when it sets none. */
type TableOption<T> = T extends { readonly options?: infer O }
  ? O extends { readonly validation: infer V }
    ? V
    : never
  : never;

/**
 * The effective setting for one table: its own option, else the schema's.
 *
 * @typeParam S - Connected schema
 * @typeParam K - Table name
 */
type ValidationOn<S extends Named, K extends keyof S["~byName"]> = Enabled<
  [TableOption<S["~byName"][K]>] extends [never]
    ? S extends { readonly "~validation": infer V }
      ? V
      : undefined
    : TableOption<S["~byName"][K]>
>;

/** Insert shape plus {@link InputMark}. */
type Marked<S extends QuerySchema, K extends keyof S["~byName"]> = InsertOf<S, K> & InputMark;

/**
 * One insert body, with optional columns left optional and the input mark.
 *
 * Guarded fields and the tenant key are already absent from the shape.
 *
 * @typeParam S - Connected schema
 * @typeParam K - Table name
 */
export type InputBody<S extends QuerySchema, K extends keyof S["~byName"]> = RequiredInsert<
  Marked<S, K>
> &
  OptionalInsert<Marked<S, K>>;

/** What `validate()` accepts: one body, or a list. */
type Bodies<S extends QuerySchema, K extends keyof S["~byName"]> =
  | InputBody<S, K>
  | readonly Marked<S, K>[];

/** The result a Standard Schema `validate` returns. */
export type StandardResult<T> =
  | { readonly value: T; readonly issues?: undefined }
  | { readonly issues: readonly ValidationIssue[] };

/** A target `jsonSchema.input` and `.output` accept. Any other string throws OKM1203. */
export type JsonSchemaTarget = "draft-2020-12" | "draft-07" | "openapi-3.0";

/** The `target` a caller passes to `jsonSchema.input` or `.output`. */
export type JsonSchemaOptions = {
  readonly target: JsonSchemaTarget | (string & {});
  readonly libraryOptions?: Record<string, unknown> | undefined;
};

/**
 * Standard JSON Schema V1 (spec 1.1): the JSON Schema of the value a validator takes
 * and of the value it returns.
 *
 * The schema is necessary and not sufficient. A rule it cannot state is named under
 * `x-okmodel.unchecked`.
 */
export type JsonSchemaConverter = {
  readonly input: (options: JsonSchemaOptions) => Record<string, unknown>;
  readonly output: (options: JsonSchemaOptions) => Record<string, unknown>;
};

/**
 * The `~standard` member of a validator.
 *
 * `validate` returns the result itself when no rule on the path is
 * asynchronous, and a promise when one is, as Standard Schema allows. Issues
 * are returned. A failure that is not a check still throws.
 *
 * @typeParam T - The value a passing call returns
 */
export type StandardProps<T> = {
  readonly version: 1;
  readonly vendor: "okmodel";
  readonly types?: { readonly input: unknown; readonly output: T } | undefined;
  validate(value: unknown): StandardResult<T> | Promise<StandardResult<T>>;
  readonly jsonSchema: JsonSchemaConverter;
};

/**
 * A request to a list endpoint, as `filters()` and `page()` read it.
 *
 * The allowed fields and relations hold a value, or an object of operators. `sort` is one of
 * the sort list. `limit` is an integer from 1 and `after` is a cursor `page()` returned.
 * The validator returns the request unchanged.
 */
export type FilterRequest = {
  readonly [field: string]: unknown;
  readonly sort?: string;
  readonly limit?: number;
  readonly after?: string | null;
};

/**
 * What `app.input.<table>.filters(spec)` returns: a Standard Schema for the request.
 *
 * An unknown key is `unknown_key`, a wrong type is `type`, a `limit` that is not an integer
 * from 1 is `integer_range`, and a `sort` outside the list is `picklist`.
 */
export type FiltersValidator = {
  readonly "~standard": StandardProps<FilterRequest>;
};

/**
 * Narrows a validator to some fields, or drops the ones it does not know.
 *
 * `pick` and `omit` return the same kind of object, so each result is a
 * Standard Schema too.
 *
 * @typeParam Body - The fields the validator checks
 */
export type BodyValidator<Body> = {
  /** Checks one body and returns it frozen. A failed check throws OKM1200. */
  validate(body: unknown): Promise<Body & InputMark>;
  /** The same checks. Issues come back instead of OKM1200. */
  check(body: unknown): Promise<readonly ValidationIssue[]>;
  /** Validates only these fields. */
  pick<const F extends readonly (keyof Body & string)[]>(
    ...fields: F
  ): BodyValidator<Pick<Body, F[number]>>;
  /** Validates every field except these. */
  omit<const F extends readonly (keyof Body & string)[]>(
    ...fields: F
  ): BodyValidator<Omit<Body, F[number]>>;
  /** The same validator, but a key it does not know is dropped and not reported. */
  strip(): BodyValidator<Body>;
  /** Standard Schema. Issues are returned. */
  readonly "~standard": StandardProps<Body & InputMark>;
};

/**
 * Members `insert` gains when this table validates.
 *
 * @typeParam S - Connected schema
 * @typeParam K - Table name
 */
export type ValidateInsert<S extends QuerySchema, K extends keyof S["~byName"]> =
  ValidationOn<S, K> extends true
    ? Omit<BodyValidator<InsertOf<S, K>>, "validate"> & {
        /**
         * Checks one row or a list and returns it frozen.
         *
         * A later insert of that value skips these rules.
         */
        validate<const T extends Bodies<S, K>>(body: T): Promise<T>;
      }
    : unknown;

/** A patch: any subset of the update shape, plus {@link InputMark}. */
type Patch<S extends QuerySchema, K extends keyof S["~byName"]> = Partial<UpdateOf<S, K>> &
  InputMark;

/**
 * Members `update` gains when this table validates.
 *
 * @typeParam S - Connected schema
 * @typeParam K - Table name
 */
export type ValidateUpdate<S extends QuerySchema, K extends keyof S["~byName"]> =
  ValidationOn<S, K> extends true
    ? Omit<BodyValidator<Partial<UpdateOf<S, K>>>, "validate"> & {
        /** Checks a patch. A `{ set }` body checks `set`. */
        validate<const T extends Patch<S, K> | { readonly set: Patch<S, K> }>(body: T): Promise<T>;
      }
    : unknown;

/**
 * What `app.output.<table>` is: the row a read returns.
 *
 * A read is trusted. `validate` returns the value unchanged and `check` finds
 * nothing. The object is a Standard Schema so a tool can read its JSON Schema.
 *
 * @typeParam Row - The row a read returns
 */
export type ReadValidator<Row> = {
  validate(value: Row): Promise<Row>;
  check(value: unknown): Promise<readonly ValidationIssue[]>;
  pick<const F extends readonly (keyof Row & string)[]>(
    ...fields: F
  ): ReadValidator<Pick<Row, F[number]>>;
  omit<const F extends readonly (keyof Row & string)[]>(
    ...fields: F
  ): ReadValidator<Omit<Row, F[number]>>;
  readonly "~standard": StandardProps<Row>;
};

/** Names of the tables whose validation is on. */
type Validating<S extends Named> = {
  [K in keyof S["~byName"] & string]: ValidationOn<S, K> extends true ? K : never;
}[keyof S["~byName"] & string];

/** One shape a table type carries: `~insert`, `~update`, or `~row`. */
type Shape<T, M extends string> = T extends { readonly [P in M]: infer V } ? V : never;

/**
 * `app.input`: one entry per table that validates.
 *
 * A table whose validation is off is not on the type. At runtime, reading it
 * throws OKM1202.
 *
 * @typeParam S - The built schema
 */
export type InputApi<S extends Named> = {
  readonly [K in Validating<S>]: {
    /** One row body, as the client sends it. */
    readonly insert: BodyValidator<Shape<S["~byName"][K & keyof S["~byName"]], "~insert">>;
    /** The patch itself, not `{ set }`. Every field is optional. */
    readonly update: BodyValidator<Partial<Shape<S["~byName"][K & keyof S["~byName"]], "~update">>>;
    /** The request of a list endpoint: the allowed fields, `sort`, `limit`, and `after`. */
    readonly filters: (spec: FilterSpec) => FiltersValidator;
  };
};

/**
 * `app.output`: one entry per table.
 *
 * @typeParam S - The built schema
 */
export type OutputApi<S extends Named> = {
  readonly [K in keyof S["~byName"] & string]: ReadValidator<Shape<S["~byName"][K], "~row">>;
};
