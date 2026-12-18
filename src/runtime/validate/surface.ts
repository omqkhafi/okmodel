/**
 * Types of the request boundary, `validators(app)`.
 *
 * Nothing here exists at runtime. The types read the schema value `schema()`
 * returned, so the boundary needs no declaration merged into any other type.
 */

import type { ValidationIssue } from "../../contracts/error.js";
import type { InputMark } from "../../contracts/rows.js";
import type { FilterSpec } from "../../dialects/pg/table.js";

/** A schema as the validators read it: its tables by name. */
export type Named = { readonly "~byName": object };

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
 * What `validators(app).<table>.filters(spec)` returns: a Standard Schema for the request.
 *
 * An unknown key is `unknown_key`, a wrong type is `type`, a `limit` that is not an integer
 * from 1 is `integer_range`, and a `sort` outside the list is `picklist`.
 */
export type FiltersValidator = {
  /** JSON Schema of the request. `target` defaults to `draft-2020-12`. */
  jsonSchema(target?: JsonSchemaTarget): Record<string, unknown>;
  readonly "~standard": StandardProps<FilterRequest>;
};

/** `T` with its members written out, so a hover shows the fields and not the alias that built them. */
type Resolved<T> = T extends infer U ? { readonly [K in keyof U]: U[K] } : never;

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
  validate(body: unknown): Promise<Resolved<Body> & InputMark>;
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
  /** JSON Schema of the body as sent. `target` defaults to `draft-2020-12`. */
  jsonSchema(target?: JsonSchemaTarget): Record<string, unknown>;
  /** Standard Schema. Issues are returned. */
  readonly "~standard": StandardProps<Body & InputMark>;
};

/**
 * What `validators(app).<table>.row` is: the row a read returns.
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
  /** JSON Schema of the row a read returns. Hidden columns are left out. */
  jsonSchema(target?: JsonSchemaTarget): Record<string, unknown>;
  readonly "~standard": StandardProps<Row>;
};

/** One path field of a route shape: the param the route names and the column it reads into. */
export type PathField<P extends string = string, C extends string = string> = {
  readonly param: P;
  readonly column: C;
};

/**
 * What `key`, `updateBy`, `insertIn`, and `scope` return: a Standard Schema for the
 * input of a route that carries part of it in the path.
 *
 * `path` lists the output fields that come from the path, with the param each is
 * read from. A shape reads its path fields by param name, as text, and returns them
 * by column name. A failed check throws OKM1200 from `validate`.
 *
 * @typeParam Out - The value a passing call returns
 * @typeParam Path - The path fields
 */
export type RouteValidator<Out, Path extends PathField = PathField> = {
  /** Checks one input and returns the value frozen. A failed check throws OKM1200. */
  validate(input: unknown): Promise<Resolved<Out>>;
  /** The same checks. Issues come back instead of OKM1200. */
  check(input: unknown): Promise<readonly ValidationIssue[]>;
  /** The fields that come from the path, frozen, in the order the call named them. */
  readonly path: readonly Path[];
  /** JSON Schema of the input as sent. Path fields carry `x-okmodel: { in: "path" }`. */
  jsonSchema(target?: JsonSchemaTarget): Record<string, unknown>;
  readonly "~standard": StandardProps<Out>;
};

/** A column of a row, by name. */
type Col<Row> = keyof Row & string;

/** Param name to column name. */
type ColumnMap<Row> = { readonly [param: string]: Col<Row> };

/** The columns a map names, by column name, with the row's types. */
type Mapped<Row, M extends ColumnMap<Row>> = { readonly [P in keyof M as M[P]]: Row[M[P]] };

/** The path fields a map names. */
type PathOf<M> = { readonly [P in keyof M & string]: PathField<P, Extract<M[P], string>> }[keyof M &
  string];

/** The columns, as a map of each to itself. */
type Selfmap<Cols extends string> = { readonly [C in Cols]: C };

/**
 * The key a route shape with no argument reads: `id` when the row has one.
 * The runtime reads the primary key itself. Name the columns to type any other key.
 */
type PrimaryKey<Row> = "id" extends keyof Row
  ? Pick<Row, "id">
  : { readonly [field: string]: unknown };

/**
 * The route shapes of one table.
 *
 * @typeParam Row - The row a read returns
 * @typeParam Insert - The insert body
 * @typeParam Update - The update patch
 */
export type RouteApi<Row, Insert, Update> = {
  /**
   * The key of `GET` and `DELETE /tasks/:id`: the primary key, a unique column,
   * or a composite unique key. Another mapped column must be a foreign key.
   */
  key(): RouteValidator<PrimaryKey<Row>>;
  key<const C extends readonly [Col<Row>, ...Col<Row>[]]>(
    ...columns: C
  ): RouteValidator<Pick<Row, C[number]>, PathOf<Selfmap<C[number]>>>;
  key<const M extends ColumnMap<Row>>(map: M): RouteValidator<Mapped<Row, M>, PathOf<M>>;
  /**
   * The key and the patch of `PATCH /tasks/:id`: `{ id, ...set }`. Every mapped
   * column is meant for `where`, and the set cannot change one.
   */
  updateBy(): RouteValidator<PrimaryKey<Row> & Partial<Update>>;
  updateBy<const C extends readonly [Col<Row>, ...Col<Row>[]]>(
    ...columns: C
  ): RouteValidator<
    Pick<Row, C[number]> & Partial<Omit<Update, C[number]>>,
    PathOf<Selfmap<C[number]>>
  >;
  updateBy<const M extends ColumnMap<Row>>(
    map: M,
  ): RouteValidator<Mapped<Row, M> & Partial<Omit<Update, M[keyof M]>>, PathOf<M>>;
  /**
   * The body of `POST /projects/:projectId/tasks`: the insert shape, with the
   * foreign keys from the path. The body cannot set one.
   */
  insertIn<const M extends ColumnMap<Row>>(
    map: M,
  ): RouteValidator<Omit<Insert, M[keyof M]> & Mapped<Row, M>, PathOf<M>>;
  /** The parent of `GET /projects/:projectId/tasks`: the foreign keys only. */
  scope<const M extends ColumnMap<Row>>(map: M): RouteValidator<Mapped<Row, M>, PathOf<M>>;
};

/** One shape a table type carries: `~insert`, `~update`, or `~row`. */
type Shape<T, M extends string> = T extends { readonly [P in M]: infer V } ? V : never;

/**
 * What `validators(app)` returns: one entry per table, with or without a rule on it.
 *
 * @typeParam S - The built schema
 */
export type ValidatorsApi<S extends Named> = {
  readonly [K in keyof S["~byName"] & string]: {
    /** One row body, as the client sends it. */
    readonly insert: BodyValidator<Shape<S["~byName"][K], "~insert">>;
    /** The patch itself, not `{ set }`. Every field is optional. */
    readonly update: BodyValidator<Partial<Shape<S["~byName"][K], "~update">>>;
    /** The row a read returns. A read is trusted, so `validate` returns its input. */
    readonly row: ReadValidator<Shape<S["~byName"][K], "~row">>;
    /** The request of a list endpoint: the allowed fields, `sort`, `limit`, and `after`. */
    readonly filters: (spec: FilterSpec) => FiltersValidator;
  } & RouteApi<
    Shape<S["~byName"][K], "~row">,
    Shape<S["~byName"][K], "~insert">,
    Shape<S["~byName"][K], "~update">
  >;
};

/**
 * The value a validator returns when a body passes.
 *
 * `Infer<typeof shapes.notes.insert>` is the validated insert body. It reads the
 * Standard Schema `types` member, so it also works on `pick`, `omit`, and `strip`.
 *
 * @typeParam V - Any value with a `~standard` member
 */
export type Infer<V> = V extends {
  readonly "~standard": { readonly types?: { readonly output: infer O } | undefined };
}
  ? O
  : never;
