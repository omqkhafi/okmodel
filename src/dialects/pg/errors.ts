/**
 * Maps a Postgres {@link DriverError} to an {@link OkmError} (spec §4.2, §14).
 *
 * Adapters normalise the driver into `DriverError`. They do not construct
 * `OkmError`. `connect()` passes its schema. A reason then comes from the
 * constraint index `schema()` stored. A catalog object is matched the same
 * way. With neither, the constraint name is parsed. The compiler stays unloaded.
 */

import { isConnectionFailure, isConnectionSqlstate } from "../../contracts/connection.js";
import {
  connectionCause,
  isDroppedConnection,
  isPoolAcquireTimeout,
  isUnsent,
} from "./connect-failure.js";
import { closedClient, CUT_MESSAGE } from "../../contracts/closed-client.js";
import type { Catalog, ConstraintObject, IndexObject } from "../../contracts/catalog/types.js";
import { parseForbidden } from "./forbidden.js";
import { constraintRows, dataCatalog, type ConstraintRow } from "./constraint-index.js";
import {
  OkmError,
  matchingParen,
  stripRowValues,
  type ErrorFields,
  type ErrorKind,
  type ErrorStatuses,
  type ForbiddenReason,
} from "../../contracts/error.js";

/**
 * Catalog and model used to name a unique, foreign key, or check.
 *
 * `connect()` passes the schema it already holds. The reference is enough:
 * matching stays in this module.
 */
export type MapPostgresErrorSchema = {
  readonly catalog: Catalog;
  /** Column tenancy, when the schema set it. Its keys are fields of every tenant table. */
  readonly tenancy?: {
    readonly key: string;
    readonly keys?: readonly string[];
  };
  readonly model: Readonly<
    Record<string, { readonly sql: string; readonly columns: readonly SqlField[] }>
  >;
};

/** One column the reason mapper can turn back into a TypeScript field. */
type SqlField = {
  readonly field: string;
  readonly sql: string;
  /** When true, mapped errors for this table keep values out of `cause` (B-33). */
  readonly sensitive?: boolean;
  /** Catalog type of the column, such as `timestamptz`. The runtime model has it. */
  readonly dataType?: string;
};

/** Options for {@link mapPostgresError}. */
export type MapPostgresErrorOptions = {
  /**
   * Keep bound parameters and row values on the error. Off unless set.
   *
   * A sensitive column stays redacted either way. The summary, the log, and
   * {@link OkmError.fields} still omit row values.
   */
  readonly includeValues?: boolean;
  /** Category overrides from `connect({ errors })`. */
  readonly http?: ErrorStatuses;
  /**
   * Schema whose catalog still has the stored name key.
   *
   * Columns in the error select the object. The stored name key is the
   * reason. A composite key that is only the SQL column list becomes the
   * TypeScript fields. With no columns, the stored name key is the reason.
   * An index keeps its full name.
   */
  readonly schema?: MapPostgresErrorSchema;
  /**
   * Table the statement targeted.
   *
   * postgres.js omits `table` on generic and aborted-connection failures while
   * still attaching `parameters` and `args` on the cause. The runtime passes the
   * handle's table so a sensitive column on that statement still redacts (B-33).
   */
  readonly table?: string;
  /**
   * Table the failing call read or wrote. It only names the place of a class 22
   * error, which PostgreSQL reports without one.
   */
  readonly target?: string;
  /**
   * `close()` already ran on the client. A call that then reaches the ended pool
   * is a closed client, not an outage: OKM1805, `unavailable`, and never retryable.
   */
  readonly closed?: true;
  /**
   * The write that failed, so a 42501 can say the caller may write but not read.
   *
   * `returning` is whether the statement sent RETURNING. `policyCommand` is what
   * the runtime read from `pg_policy` for the policy the message names. Without
   * it a refusal stays `policy`.
   */
  readonly write?: {
    readonly op: "insert" | "update" | "delete";
    readonly returning: boolean;
    readonly policyCommand?: "select" | "other" | undefined;
  };
};

/**
 * Maps a thrown driver error into an {@link OkmError}.
 *
 * An {@link OkmError} passes through. `timeout`, `cancelled`, and
 * `outcome_unknown` follow the driver kind (D124). `57014` without that kind
 * is `timeout`, because `cancelled` comes only from the caller's signal.
 *
 * @param error - Caught value, usually a `DriverError`
 * @param options - `includeValues` keeps bound parameters on a non-sensitive error
 * @returns A categorised error
 */
export function mapPostgresError(error: unknown, options?: MapPostgresErrorOptions): OkmError {
  if (error instanceof OkmError) return error;
  if (isPoolAcquireTimeout(error)) {
    return new OkmError(
      "OKM1846",
      "Timed out waiting for a connection. This pool did not hand one out within timeouts.acquire.",
    );
  }
  if (!isDriverError(error)) return OkmError.from(error);
  const search = searchInputError(error, options);
  if (search !== undefined) return search;
  const trgm = missingTrgmError(error);
  if (trgm !== undefined) return trgm;
  const range = incRangeError(error);
  if (range !== undefined) return range;
  const kind = kindOf(error);
  // A write close() ended after it was sent is not "closed": it may have happened.
  const cutWrite = error.message === CUT_MESSAGE && Reflect.get(error, "okmSent") === true;
  if (kind === "unavailable" && options?.closed === true && !cutWrite) {
    return closedClient({
      cause: error,
      ...(options.http !== undefined ? { http: options.http } : {}),
    });
  }
  if (kind === "unavailable" && Reflect.get(error, "okmSent") === true && !isUnsent(error)) {
    return writeLost(error, options);
  }
  const seen = columnsOf(error);
  const guarded = kind === "foreign_key" ? tenantGuard(options?.schema, error.table, seen) : false;
  const columns = guarded
    ? seen.filter((column) => !isTenantColumn(options?.schema, error.table, column))
    : seen;
  const noPartition =
    error.sqlstate === "23514" && (error.constraint === undefined || error.constraint.length === 0);
  const forbidden = kind === "forbidden" ? forbiddenOf(error, options) : undefined;
  const hint = noPartition
    ? {
        reason: "no_partition",
        fix: { summary: "Run okm partitions maintain." },
      }
    : (forbidden ?? hintOf(error, kind));
  const fieldReason =
    hint?.reason ??
    (kind === "not_null"
      ? "not_null"
      : guarded && error.constraint !== undefined
        ? error.constraint
        : reasonOf(kind, error.table, error.constraint, columns, options?.schema));
  // A check reports no column, so `columns` and `fields` come from the schema's own constraint.
  const declared =
    kind === "check" && columns.length === 0
      ? declaredColumns(options?.schema, error.table, error.constraint)
      : [];
  // An expression key names the one column it reads, so `fields` and the sensitive check use a column.
  const named = columnsOfExpressions(
    options?.schema,
    error.table,
    columns.length > 0 ? columns : declared,
  );
  // A domain check reports no table either, and the call that failed is the only place to read it.
  const table =
    error.table ?? forbidden?.table ?? (kind === "check" ? domainTable(error, options) : undefined);
  const sensitive = needsSafeCause(
    options?.schema,
    table,
    named,
    options?.table ?? statementTableOf(error),
  );
  const redact = sensitive || options?.includeValues !== true;
  const values = redact ? undefined : valuesOf(error.detail, columns);
  const code = kind === "outcome_unknown" ? "OKM1401" : kind;
  const summary =
    (noPartition ? noPartitionSummary(error, sensitive) : undefined) ??
    summaryOf(kind, error, columns, fieldReason, options);
  return new OkmError(
    code,
    guarded ? `${summary}: the referenced row is not in this tenant.` : summary,
    {
      kind,
      fieldReason,
      ...(hint !== undefined ? { fix: hint.fix } : {}),
      ...(table !== undefined ? { table } : {}),
      ...(named.length > 0 ? { columns: named } : {}),
      ...(forbidden?.fields !== undefined ? { fields: forbidden.fields } : {}),
      ...(error.constraint !== undefined ? { constraint: error.constraint } : {}),
      ...(error.sqlstate !== undefined ? { sqlstate: error.sqlstate } : {}),
      ...(error.detail !== undefined && !sensitive ? { detail: error.detail } : {}),
      ...(error.hint !== undefined && !sensitive ? { hint: error.hint } : {}),
      batchIndex: error.batchIndex,
      cause: redact ? safeCause(error) : (error.cause ?? error),
      ...(values !== undefined ? { includeValues: true, values } : {}),
      ...(options?.http !== undefined ? { http: options.http } : {}),
    },
  );
}

/**
 * A write statement was sent and its connection was lost: OKM1402.
 *
 * Typed writes, typed raw, and class raw set the mark for one statement outside
 * `tx()`. The row may have been written. Reads, a write inside `tx()`, and a
 * failure before the statement could be sent stay `unavailable`. The error is
 * never retried, and the fix says to check with an idempotency key.
 *
 * @param error - The driver error the write runner marked as sent
 * @param options - Mapper options
 * @returns The unknown-outcome error
 */
function writeLost(error: DriverShape, options: MapPostgresErrorOptions | undefined): OkmError {
  return new OkmError(
    "OKM1402",
    "The connection was lost after the write was sent. The write may or may not have happened.",
    {
      kind: "outcome_unknown",
      fix: {
        summary:
          "Check whether the write landed, using an idempotency key, before retrying. This error is never retried automatically.",
      },
      ...(error.sqlstate !== undefined ? { sqlstate: error.sqlstate } : {}),
      cause: redactBound(error, options, columnsOf(error))
        ? safeCause(error)
        : (error.cause ?? error),
      ...(options?.http !== undefined ? { http: options.http } : {}),
    },
  );
}

/**
 * Bound parameters stay off the cause unless `includeValues` is set.
 *
 * A sensitive column or table stays redacted even when that opt-in is set.
 */
function redactBound(
  error: DriverShape,
  options: MapPostgresErrorOptions | undefined,
  columns: readonly string[],
): boolean {
  if (
    needsSafeCause(options?.schema, error.table, columns, options?.table ?? statementTableOf(error))
  ) {
    return true;
  }
  return options?.includeValues !== true;
}

/**
 * Whether this failure may carry a sensitive value in the driver cause (B-33).
 *
 * True when the error's table or the statement's table has a sensitive column,
 * or when a named column is sensitive on any table in the schema.
 *
 * @param schema - Connected schema, when `connect` passed one
 * @param table - SQL table from the driver error
 * @param columns - SQL column names parsed from the error
 * @param statementTable - Table the statement targeted, when the driver omitted it
 */
function needsSafeCause(
  schema: MapPostgresErrorSchema | undefined,
  table: string | undefined,
  columns: readonly string[],
  statementTable?: string,
): boolean {
  if (schema === undefined) return false;
  if (tableHasSensitive(schema, table) || tableHasSensitive(schema, statementTable)) {
    return true;
  }
  if (columns.length === 0) return false;
  for (const item of Object.values(schema.model)) {
    for (const column of item.columns) {
      if (column.sensitive !== true) continue;
      for (const name of columns) {
        if (column.sql === name || column.field === name) return true;
      }
    }
  }
  return false;
}

function tableHasSensitive(schema: MapPostgresErrorSchema, table: string | undefined): boolean {
  const model = modelForTable(schema, table);
  return model !== undefined && model.columns.some((column) => column.sensitive === true);
}

/**
 * Table the runtime stamped on a driver error when the server omitted `table`.
 *
 * Write and `raw` set `okmTable` before {@link mapPostgresError} runs (B-33).
 *
 * @param error - Normalised driver error
 */
function statementTableOf(error: DriverShape): string | undefined {
  const marked = Reflect.get(error, "okmTable");
  return typeof marked === "string" && marked.length > 0 ? marked : undefined;
}

/**
 * Cause fields that cannot hold a row value.
 *
 * Omits `detail`, parameters, `where`, and `internalQuery`. A dropped
 * connection may keep its fixed driver text. Row values stay off.
 *
 * @param error - Normalised driver error
 */
function safeCause(error: DriverShape): Readonly<Record<string, string>> {
  const out: Record<string, string> = { name: "DriverError" };
  if (error.sqlstate !== undefined) out.sqlstate = error.sqlstate;
  if (error.constraint !== undefined) out.constraint = error.constraint;
  if (error.table !== undefined) out.table = error.table;
  if (error.column !== undefined) out.column = error.column;
  const nested = error.cause;
  if (typeof nested === "object" && nested !== null) {
    const code = Reflect.get(nested, "code");
    if (typeof code === "string" && code.length > 0 && code.length <= 64) out.code = code;
    const extra = connectionCause(nested);
    if (out.code === undefined && extra.code !== undefined) out.code = extra.code;
    if (extra.message !== undefined) out.message = extra.message;
  }
  return out;
}

function modelForTable(
  schema: MapPostgresErrorSchema,
  table: string | undefined,
): MapPostgresErrorSchema["model"][string] | undefined {
  if (table === undefined) return undefined;
  for (const item of Object.values(schema.model)) {
    if (item.sql === table) return item;
  }
  return schema.model[table];
}

/** TLS and certificate codes from Node, OpenSSL, and Bun.sql (QA-L9). */
const TLS_CODE =
  /^(ERR_TLS_|ERR_POSTGRES_TLS_|SELF_SIGNED_CERT_|DEPTH_ZERO_SELF_SIGNED_CERT$|UNABLE_TO_VERIFY_LEAF_SIGNATURE$)/;

/**
 * Reports whether the driver failed on TLS or a certificate (QA-L9).
 *
 * The TLS error is the driver error's `cause`.
 *
 * @param error - The driver error
 * @returns True when the cause carries a TLS code
 */
function isTlsFailure(error: DriverShape): boolean {
  const cause: unknown = error.cause;
  const code = typeof cause === "object" && cause !== null ? Reflect.get(cause, "code") : undefined;
  return typeof code === "string" && TLS_CODE.test(code);
}

type DriverShape = {
  readonly message: string;
  readonly sqlstate: string | undefined;
  readonly constraint: string | undefined;
  readonly table: string | undefined;
  readonly column: string | undefined;
  readonly detail: string | undefined;
  readonly hint: string | undefined;
  readonly batchIndex: number | null;
  readonly kind: "timeout" | "cancelled" | "outcome_unknown" | undefined;
  readonly cause: unknown;
};

function isDriverError(error: unknown): error is DriverShape {
  if (!(error instanceof Error) || error.name !== "DriverError") return false;
  return "batchIndex" in error;
}

/**
 * Maps a text-search failure the server reports.
 *
 * `42601` is a malformed advanced search (OKM1120) when the message names a
 * `tsquery` or the statement is a search predicate (`to_tsquery`). `42704`
 * for a missing text search configuration is OKM1122. Other syntax errors
 * stay `driver`.
 *
 * @param error - The driver error
 * @returns The mapped error, or `undefined` when this is not a search failure
 */
function searchQuery(error: DriverShape): boolean {
  const cause = error.cause;
  if (typeof cause !== "object" || cause === null) return false;
  const query = Reflect.get(cause, "query");
  return typeof query === "string" && query.includes("to_tsquery");
}

function searchInputError(
  error: DriverShape,
  options?: MapPostgresErrorOptions,
): OkmError | undefined {
  const sqlstate = error.sqlstate;
  const message = error.message;
  const columns = columnsOf(error);
  const cause = redactBound(error, options, columns) ? safeCause(error) : (error.cause ?? error);
  if (sqlstate === "42601" && (message.includes("tsquery") || searchQuery(error))) {
    return new OkmError("OKM1120", `Search input is not valid. ${stripRowValues(message)}`, {
      kind: "invalid",
      sqlstate,
      cause,
      fix: {
        summary: "Fix the advanced search text, or use natural, any-word, all-words, or phrase.",
      },
    });
  }
  if (
    sqlstate === "42704" &&
    message.includes("text search configuration") &&
    message.includes("does not exist")
  ) {
    return new OkmError("OKM1122", stripRowValues(message), {
      kind: "invalid",
      sqlstate,
      cause,
      fix: {
        summary:
          "Use a configuration that exists, such as english, or omit language. Declare your own with searchLanguage() and list it in schema({ searchLanguages }).",
      },
    });
  }
  return undefined;
}

/**
 * Maps a missing `pg_trgm` distance or similarity to the extension error.
 *
 * `<->` on text and `similarity()` are the new values. `%` and `%>` stay a
 * driver error, and `<->` on a vector stays one too. The message is the one
 * `okm` already uses when a declared extension is not installed. An extension
 * that exists only in another schema fails the same way: the operator was
 * schema-qualified to the declared schema, and that schema does not have it.
 *
 * @param error - The driver error
 * @returns OKM1811, or `undefined` when this is not that failure
 */
function missingTrgmError(error: DriverShape): OkmError | undefined {
  if (error.sqlstate !== "42883" || !isMissingTrgm(error.message)) return undefined;
  return new OkmError("OKM1811", "Extension pg_trgm is not installed on the server.", {
    kind: "invalid",
    sqlstate: error.sqlstate,
    cause: error.cause ?? error,
    fix: {
      summary:
        "Install the extension, or remove the declaration. okm doctor reports this against the connected server.",
    },
  });
}

/**
 * Reports whether a 42883 message is text `<->` or `similarity()` on text.
 *
 * @param message - Server message
 * @returns `true` when the missing operator or function is the trigram score
 */
function isMissingTrgm(message: string): boolean {
  const fn = /function similarity\(([^)]*)\) does not exist/i.exec(message);
  if (fn?.[1] !== undefined) return textArguments(fn[1]);
  const op = /operator does not exist:\s+(.+?)\s+(?:[\w".]+\.)?<->\s+(\S+)/i.exec(message);
  if (op?.[1] === undefined || op[2] === undefined) return false;
  return textType(op[1]) && textType(op[2]);
}

/**
 * Reports whether every `similarity()` argument is text or unknown.
 *
 * @param args - The type list inside the parentheses
 * @returns `true` when none of the arguments is a vector or another type
 */
function textArguments(args: string): boolean {
  const parts = args
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 && parts.every((part) => textType(part));
}

/**
 * Reports whether a Postgres type name is text-like.
 *
 * `unknown` is included because a bound parameter is unknown until cast.
 *
 * @param type - One argument or operand type
 * @returns `true` for text, varchar, char, citext, name, and unknown
 */
function textType(type: string): boolean {
  const name = type.trim().toLowerCase().replace(/"/g, "");
  if (name.includes("vector")) return false;
  return (
    name === "text" ||
    name === "unknown" ||
    name === "citext" ||
    name === "name" ||
    name === "char" ||
    name === "character" ||
    name === "character varying" ||
    name.startsWith("character(") ||
    name.startsWith("character varying(") ||
    name.startsWith("varchar(") ||
    name.startsWith("char(")
  );
}

/** The text `INC_RANGE_MARKER` starts, as PostgreSQL quotes it in any language: the column, then the total. */
const INC_RANGE = /"okm:inc:(.*):(-?\d*)"/s;

/**
 * Maps the refusal of a guarded `inc` to OKM1210 (R3-05).
 *
 * The statement fails with SQLSTATE `22P02` (`invalid input syntax for type integer`) and
 * the quoted text names the column and the total. The SQLSTATE and the marker both have to
 * match, and the server's language does not matter, so no other input error is read as this
 * one. The row is unchanged: the statement stored nothing. A hidden or sensitive column sends
 * no total, so the message does not name one.
 *
 * @param error - The driver error
 * @returns The mapped error, or `undefined` when this is not that refusal
 */
function incRangeError(error: DriverShape): OkmError | undefined {
  if (error.sqlstate !== "22P02") return undefined;
  const found = INC_RANGE.exec(error.message);
  if (found === null) return undefined;
  const [, field = "", total = ""] = found;
  const range = `from ${String(Number.MIN_SAFE_INTEGER)} to ${String(Number.MAX_SAFE_INTEGER)}`;
  return new OkmError(
    "OKM1210",
    `bigint ${field} ${total === "" ? "total" : total} must be an integer ${range} when as is number. inc left the row unchanged.`,
    {
      kind: "invalid",
      sqlstate: error.sqlstate,
      fix: {
        summary: `Read ${field} as a string with bigint({ as: "string" }) to count past 2^53, or add a smaller amount.`,
      },
    },
  );
}

function kindOf(error: DriverShape): ErrorKind {
  if (error.kind === "timeout" || error.kind === "cancelled" || error.kind === "outcome_unknown") {
    return error.kind;
  }
  const sqlstate = error.sqlstate;
  if (sqlstate !== undefined && !(sqlstate === "42501" && isNotForbidden(error))) {
    const mapped = kindFromSqlstate(sqlstate);
    if (mapped !== undefined) return mapped;
  }
  if (isTlsFailure(error) || isConnectionFailure(error) || isDroppedConnection(error)) {
    return "unavailable";
  }
  return "driver";
}

/** A refresh by a non-owner is a 42501 that stays `driver` with reason `not_owner`. */
function isNotForbidden(error: DriverShape): boolean {
  return error.message.includes("materialized view");
}

type ForbiddenHint = {
  readonly reason: ForbiddenReason;
  readonly fix: { readonly summary: string };
  readonly table?: string;
  readonly fields?: ErrorFields;
};

/** What the verifier of a signed session context puts in the DETAIL of its 42501. */
const SIGNED_CONTEXT = /\breason=(signature|stale|key)\b/;

function contextRefusal(why: "signature" | "stale" | "key"): ForbiddenHint {
  if (why === "key") {
    return {
      reason: "key",
      fields: { reason: why },
      fix: {
        summary:
          "The context was signed with a key the database does not hold. Run okm migrate apply so the key table has every key in signed.keys.",
      },
    };
  }
  return {
    reason: "context",
    fields: { reason: why },
    fix: {
      summary:
        why === "stale"
          ? "The signed context is older or newer than maxAge. Check the clock of the app host against the database host, or raise maxAge."
          : "The database did not accept the signed context. It was changed, or signed with the wrong key. Set it only through db.with().",
    },
  };
}

/**
 * The reason, fix, and fields of a 42501 refusal.
 *
 * The reason comes from the message. A named policy that the runtime found to
 * be a SELECT policy, on a write that sent RETURNING, is `returning`. The fix
 * names the table and the policy or grant, never a row value.
 *
 * @param error - The driver error
 * @param options - The failed write and the policy command the runtime read
 * @returns The hint for the mapped error
 */
function forbiddenOf(error: DriverShape, options?: MapPostgresErrorOptions): ForbiddenHint {
  const signed = SIGNED_CONTEXT.exec(error.detail ?? "");
  if (signed !== null) return contextRefusal(signed[1] as "signature" | "stale" | "key");
  const parsed = parseForbidden(error.message);
  const table = error.table ?? parsed?.table;
  const on = table === undefined ? "this table" : `"${table}"`;
  const named = table === undefined ? {} : { table };
  if (parsed?.reason !== "policy") {
    const object = parsed?.object === undefined ? on : `"${parsed.object}"`;
    return {
      reason: "privilege",
      fix: {
        summary: `The connected role lacks a grant on ${object}. Check its GRANT.`,
      },
      ...named,
    };
  }
  const { policy } = parsed;
  const fields = policy === undefined ? {} : { fields: { policy } };
  const write = options?.write;
  if (write?.returning === true && policy !== undefined && write.policyCommand === "select") {
    return {
      reason: "returning",
      fix: {
        summary: `This caller may ${write.op} but not read the row. Pass { returning: false }.`,
      },
      ...named,
      ...fields,
    };
  }
  const label = policy === undefined ? "" : ` "${policy}"`;
  return {
    reason: "policy",
    fix: {
      summary: `A row-level security policy${label} on ${on} rejected the row. Check that policy's USING and WITH CHECK for this role.`,
    },
    ...named,
    ...fields,
  };
}

/** Fix text for a reason the database or the TLS layer names (QA-L8, QA-L9). */
const MIGRATE_FIX = {
  summary:
    "Run okm migrate apply so the object exists, then check okm migrate status. The reason names the missing object.",
};

const TLS_FIX = {
  summary:
    "Pass ssl: Ssl.require to encrypt without verifying the certificate, or ssl: { mode: Ssl.verifyFull, ca } with the CA the certificate chains to. Ssl is exported from the driver entry.",
};

/**
 * The reason and fix for an error that has more than the kind says (QA-L8, QA-L9).
 *
 * The kind does not change. `42P01` and `42703` keep `driver`, and a TLS failure
 * keeps `unavailable`. Only the field reason and the fix are added.
 *
 * @param error - The driver error
 * @param kind - The kind {@link kindOf} picked
 * @returns The reason and fix, or `undefined` when there is nothing more to say
 */
function hintOf(
  error: DriverShape,
  kind: ErrorKind,
): { readonly reason: string; readonly fix: { readonly summary: string } } | undefined {
  if (error.sqlstate === "42P01") return { reason: "undefined_table", fix: MIGRATE_FIX };
  if (error.sqlstate === "42703") return { reason: "undefined_column", fix: MIGRATE_FIX };
  const refresh = refreshHint(error);
  if (refresh !== undefined) return refresh;
  if (kind === "unavailable" && error.sqlstate === undefined && isTlsFailure(error)) {
    return { reason: "tls", fix: TLS_FIX };
  }
  return undefined;
}

/**
 * Fix lines for `REFRESH MATERIALIZED VIEW` failures.
 *
 * The kind stays `driver`. `0A000` is an unpopulated concurrent refresh.
 * `55000` is a concurrent refresh with no unique index. `42501` is a caller
 * who does not own the view.
 *
 * @param error - The driver error
 * @returns The reason and fix, or `undefined` when this is not a refresh failure
 */
function refreshHint(
  error: DriverShape,
): { readonly reason: string; readonly fix: { readonly summary: string } } | undefined {
  if (error.sqlstate === "0A000" && error.message.includes("materialized view is not populated")) {
    return {
      reason: "not_populated",
      fix: {
        summary: "Refresh once without CONCURRENTLY so the view is populated.",
      },
    };
  }
  if (
    error.sqlstate === "55000" &&
    error.message.includes("cannot refresh materialized view") &&
    error.message.includes("concurrently")
  ) {
    return {
      reason: "no_unique_index",
      fix: {
        summary: "Add a unique index with no WHERE clause, or refresh without CONCURRENTLY.",
      },
    };
  }
  if (error.sqlstate === "42501" && error.message.includes("materialized view")) {
    return {
      reason: "not_owner",
      fix: {
        summary:
          "Refresh runs as the owner, the migration role. Connect as that role and call refresh(), or run REFRESH MATERIALIZED VIEW as that role. The application role is not the owner.",
      },
    };
  }
  return undefined;
}

function kindFromSqlstate(sqlstate: string): ErrorKind | undefined {
  switch (sqlstate) {
    case "23505":
      return "unique";
    case "23502":
      return "not_null";
    case "23514":
      return "check";
    case "23503":
    case "23001":
      return "foreign_key";
    case "23P01":
      return "exclusion";
    case "23000":
      return "conflict";
    case "40001":
      return "serialization";
    case "40P01":
      return "deadlock";
    case "55P03":
      return "lock_timeout";
    case "57014":
      return "timeout";
    case "40003":
      return "outcome_unknown";
    case "25006":
      return "read_only";
    case "42501":
      return "forbidden";
    default:
      if (isConnectionSqlstate(sqlstate)) return "unavailable";
      if (sqlstate.startsWith("22")) return "invalid";
      if (sqlstate.startsWith("53")) return "unavailable";
      return undefined;
  }
}

function reasonOf(
  kind: ErrorKind,
  table: string | undefined,
  constraint: string | undefined,
  columns: readonly string[],
  schema: MapPostgresErrorSchema | undefined,
): string {
  if (schema !== undefined && table !== undefined) {
    const rows = constraintRows(schema);
    if (rows !== undefined) {
      const matched = matchRow(rows, table, constraint, columns);
      if (matched !== undefined) return reasonFromRow(schema, table, matched, columns);
      return reasonFromName(kind, table, constraint);
    }
    const catalog = dataCatalog(schema);
    if (catalog !== undefined) {
      const matched = matchObject(catalog, table, constraint, columns);
      if (matched !== undefined) return reasonFromObject(schema, table, matched, columns);
    }
  }
  return reasonFromName(kind, table, constraint);
}

function reasonFromName(
  kind: ErrorKind,
  table: string | undefined,
  constraint: string | undefined,
): string {
  if (constraint === undefined || constraint.length === 0) return kind;
  if (table !== undefined) {
    if (constraint === `${table}_pkey`) return "pkey";
    const prefix = `${table}_`;
    if (constraint.startsWith(prefix)) {
      const rest = constraint.slice(prefix.length);
      const nameKey = nameKeyOf(rest);
      if (nameKey !== undefined) return nameKey;
    }
  }
  return constraint;
}

function matchObject(
  catalog: Catalog,
  table: string,
  constraint: string | undefined,
  columns: readonly string[],
): ConstraintObject | IndexObject | undefined {
  const rows: (ConstraintObject | IndexObject)[] = [];
  for (const object of catalog.objects) {
    if (object.kind !== "constraint" && object.kind !== "index") continue;
    if (object.identity.parent.name !== table) continue;
    rows.push(object);
  }
  if (columns.length > 0) {
    const key = columns.join(",");
    const hits = rows.filter((object) => object.definition.columns.join(",") === key);
    if (constraint !== undefined) {
      const named = hits.find((object) => object.identity.name === constraint);
      if (named !== undefined) return named;
    }
    const only = hits.length === 1 ? hits[0] : undefined;
    if (only !== undefined) return only;
  }
  if (constraint === undefined) return undefined;
  return rows.find((object) => object.identity.name === constraint);
}

function matchRow(
  rows: readonly ConstraintRow[],
  table: string,
  constraint: string | undefined,
  columns: readonly string[],
): ConstraintRow | undefined {
  const found: ConstraintRow[] = [];
  for (const row of rows) {
    if (row.table !== table) continue;
    found.push(row);
  }
  if (columns.length > 0) {
    const key = columns.join(",");
    const hits = found.filter((row) => row.columns.join(",") === key);
    if (constraint !== undefined) {
      const named = hits.find((row) => row.name === constraint);
      if (named !== undefined) return named;
    }
    const only = hits.length === 1 ? hits[0] : undefined;
    if (only !== undefined) return only;
  }
  if (constraint === undefined) return undefined;
  return found.find((row) => row.name === constraint);
}

function reasonFromRow(
  schema: MapPostgresErrorSchema,
  table: string,
  row: ConstraintRow,
  columns: readonly string[],
): string {
  if (row.kind === "index") return row.name;
  if (columns.length === 0) return row.nameKey;
  const sqlKey = row.columns.join("_");
  if (row.nameKey !== sqlKey || row.columns.length < 2) return row.nameKey;
  return fieldKey(schema, table, row.columns) ?? row.nameKey;
}

function reasonFromObject(
  schema: MapPostgresErrorSchema,
  table: string,
  object: ConstraintObject | IndexObject,
  columns: readonly string[],
): string {
  if (object.kind === "index") return object.identity.name;
  const nameKey = object.definition.nameKey;
  if (columns.length === 0) return nameKey;
  const sqlKey = object.definition.columns.join("_");
  if (nameKey !== sqlKey || object.definition.columns.length < 2) return nameKey;
  return fieldKey(schema, table, object.definition.columns) ?? nameKey;
}

function fieldKey(
  schema: MapPostgresErrorSchema,
  table: string,
  columns: readonly string[],
): string | undefined {
  let model: MapPostgresErrorSchema["model"][string] | undefined;
  for (const item of Object.values(schema.model)) {
    if (item.sql === table) {
      model = item;
      break;
    }
  }
  if (model === undefined) return undefined;
  const fields: string[] = [];
  for (const column of columns) {
    const found = model.columns.find((item) => item.sql === column);
    if (found === undefined) return undefined;
    fields.push(found.field);
  }
  return fields.join("_");
}

/**
 * The columns the schema declares for a named constraint.
 *
 * PostgreSQL reports a failed check with its table and name but no column. A check
 * written with column handles has its columns in the schema, so `columns` and
 * `fields` name them, keyed by SQL column name like a unique key. A check written
 * as plain text declares none, and the lists stay empty.
 *
 * @param schema - Schema the client holds, when it passed one
 * @param table - SQL table the error names
 * @param constraint - SQL constraint name the server reported
 * @returns The declared SQL columns, or an empty list
 */
function declaredColumns(
  schema: MapPostgresErrorSchema | undefined,
  table: string | undefined,
  constraint: string | undefined,
): readonly string[] {
  if (schema === undefined || table === undefined || constraint === undefined) return [];
  const rows = constraintRows(schema);
  if (rows !== undefined) {
    const row = rows.find(
      (item) => item.kind === "constraint" && item.table === table && item.name === constraint,
    );
    return row?.columns ?? [];
  }
  const catalog = dataCatalog(schema);
  if (catalog === undefined) return [];
  for (const object of catalog.objects) {
    if (object.kind !== "constraint" || object.identity.parent.name !== table) continue;
    if (object.identity.name === constraint) return object.definition.columns;
  }
  return [];
}

/**
 * The table a domain check failed on, from the call that failed.
 *
 * A domain check is reported with the domain's constraint name and no table or column.
 * The write or read the runtime was running names its table, so `table` is that one. A
 * statement that touches a second table through a trigger would name the first. No
 * column is named: the same domain can type several columns of the table.
 *
 * @param error - Normalised driver error
 * @param options - Mapper options carrying the failed call's table
 * @returns SQL table name, or `undefined` when the call named none
 */
function domainTable(
  error: DriverShape,
  options: MapPostgresErrorOptions | undefined,
): string | undefined {
  if (error.constraint === undefined || error.constraint.length === 0) return undefined;
  const named = options?.target ?? options?.table ?? statementTableOf(error);
  if (named === undefined || options?.schema === undefined) return named;
  return modelForTable(options.schema, named)?.sql ?? named;
}

/**
 * Replaces a key expression by the column it reads, when it reads exactly one.
 *
 * A unique index on `lower(email)` reports the key `lower(email)`. A client that
 * shows `fields` needs the column, so the field is keyed `email`. The summary keeps
 * the expression. An expression over two columns, or none, stays as it is.
 *
 * @param schema - Schema the client holds, when it passed one
 * @param table - SQL table the error names
 * @param columns - Key columns as the server printed them
 * @returns The same list with each single-column expression replaced
 */
function columnsOfExpressions(
  schema: MapPostgresErrorSchema | undefined,
  table: string | undefined,
  columns: readonly string[],
): readonly string[] {
  if (schema === undefined || table === undefined) return columns;
  const model = Object.values(schema.model).find((item) => item.sql === table);
  if (model === undefined) return columns;
  const known = new Set(model.columns.map((item) => item.sql));
  let changed = false;
  const named: string[] = [];
  for (const column of columns) {
    const read = known.has(column) ? undefined : singleColumn(column, known);
    if (read !== undefined) changed = true;
    const next = read ?? column;
    if (!named.includes(next)) named.push(next);
  }
  return changed ? named : columns;
}

/** The one table column an expression names, or `undefined` when it names none or several. */
function singleColumn(expression: string, known: ReadonlySet<string>): string | undefined {
  const found = new Set<string>();
  for (const match of expression.matchAll(
    /"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*)(?!\w*\s*\()/g,
  )) {
    const name = match[1] === undefined ? (match[2] ?? "") : match[1].replaceAll('""', '"');
    if (known.has(name)) found.add(name);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

function nameKeyOf(rest: string): string | undefined {
  const tags = ["_fkey", "_excl", "_check", "_key"] as const;
  for (const tag of tags) {
    if (rest.endsWith(tag) && rest.length > tag.length) return rest.slice(0, -tag.length);
  }
  return undefined;
}

function columnsOf(error: DriverShape): readonly string[] {
  if (error.column !== undefined && error.column.length > 0) return [unquote(error.column)];
  const detail = error.detail;
  if (detail !== undefined) {
    const fromKey = keyColumns(detail);
    if (fromKey.length > 0) return fromKey;
  }
  const fromMessage = quotedColumn(error.message);
  return fromMessage === undefined ? [] : [fromMessage];
}

function keyColumns(detail: string): readonly string[] {
  const marker = "Key (";
  const start = detail.indexOf(marker);
  if (start === -1) return [];
  const open = start + marker.length - 1;
  const end = matchingParen(detail, open);
  if (end === undefined) return [];
  return splitList(detail.slice(open + 1, end));
}

function valuesOf(
  detail: string | undefined,
  columns: readonly string[],
): Readonly<Record<string, string>> | undefined {
  if (detail === undefined || columns.length === 0) return undefined;
  const marker = "=(";
  const start = detail.indexOf(marker);
  if (start === -1) return undefined;
  const open = start + 1;
  const end = matchingParen(detail, open);
  if (end === undefined) return undefined;
  const parts = splitList(detail.slice(open + 1, end));
  if (parts.length !== columns.length) return undefined;
  const values: Record<string, string> = {};
  for (let index = 0; index < columns.length; index += 1) {
    const column = columns[index];
    const value = parts[index];
    if (column === undefined || value === undefined) continue;
    values[column] = value;
  }
  return values;
}

function quotedColumn(message: string): string | undefined {
  const marker = 'column "';
  const start = message.indexOf(marker);
  if (start === -1) return undefined;
  const from = start + marker.length;
  const end = message.indexOf('"', from);
  if (end === -1) return undefined;
  return message.slice(from, end);
}

function splitList(inner: string): readonly string[] {
  const parts = inner.split(",");
  const names: string[] = [];
  for (const part of parts) {
    const name = unquote(part.trim());
    if (name.length > 0) names.push(name);
  }
  return names;
}

function unquote(name: string): string {
  if (name.startsWith('"') && name.endsWith('"') && name.length >= 2) {
    return name.slice(1, -1);
  }
  return name;
}

/**
 * The summary for a row no partition holds: the key and its value, which is the period to create.
 * The value is the server's own detail, so a sensitive table does not print it.
 */
function noPartitionSummary(error: DriverShape, sensitive: boolean): string | undefined {
  const found = /^Partition key of the failing row contains \((.*)\) = \((.*)\)\.?$/.exec(
    error.detail ?? "",
  );
  if (found?.[1] === undefined || found[2] === undefined) return undefined;
  const on = error.table === undefined ? "the table" : error.table;
  return sensitive
    ? `No partition of ${on} holds this key (no_partition)`
    : `No partition of ${on} holds ${found[1]} = ${found[2]} (no_partition)`;
}

function summaryOf(
  kind: ErrorKind,
  error: DriverShape,
  columns: readonly string[],
  fieldReason: string,
  options?: MapPostgresErrorOptions,
): string {
  const label = labelOf(kind);
  if (kind === "driver" && fieldReason === "not_owner") {
    return "The application role cannot refresh a materialized view. Refresh runs as the owner, the migration role.";
  }
  if (kind === "driver") return stripRowValues(error.message);
  // NOWAIT and a lock_timeout both answer 55P03. Only NOWAIT says it could not obtain the lock.
  if (kind === "lock_timeout" && error.message.includes("could not obtain lock")) {
    return "The lock was busy.";
  }
  const where = place(error.table, columns);
  if (kind === "exclusion") {
    const name = error.constraint === undefined ? "" : ` ${error.constraint}`;
    return `${label}${name} on ${where ?? "the row"} (${fieldReason})`;
  }
  if (where === undefined) return kind === "invalid" ? invalidValue(label, error, options) : label;
  if (fieldReason === kind) return `${label} on ${where}`;
  return `${label} on ${where} (${fieldReason})`;
}

/**
 * What PostgreSQL did not say about a rejected value: the table the call used,
 * the reason for its SQLSTATE, and the fields of that table that can hold it.
 */
function invalidValue(
  label: string,
  error: DriverShape,
  options?: MapPostgresErrorOptions,
): string {
  const state = error.sqlstate;
  const reason = state === undefined ? undefined : INVALID_REASONS[state];
  if (reason === undefined) return label;
  const target = options?.target;
  const fields =
    target === undefined
      ? ""
      : fieldsHolding(options?.schema?.model[target]?.columns, reason.types, reason.noun);
  return `${label}${target === undefined ? "" : ` on ${target}`} (${state ?? ""}: ${reason.text}${fields})`;
}

function fieldsHolding(
  columns: readonly SqlField[] | undefined,
  types: RegExp,
  noun: string,
): string {
  const names = (columns ?? [])
    .filter((column) => column.dataType !== undefined && types.test(column.dataType))
    .map((column) => column.field);
  return names.length === 0 ? "" : `. Check the ${noun} fields ${names.join(", ")}`;
}

/** Class 22 reasons by SQLSTATE: the sentence, the column types it can come from, and what to call them. */
const INVALID_REASONS: Readonly<
  Record<string, { readonly text: string; readonly types: RegExp; readonly noun: string }>
> = {
  "22001": {
    text: "a value is longer than its column allows",
    types: /^(?:varchar|char|character|bpchar)/,
    noun: "length-limited text",
  },
  "22003": {
    text: "a number is outside the range of its column",
    types: /^(?:smallint|int|integer|bigint|numeric|decimal|real|double|serial)/,
    noun: "number",
  },
  "22007": {
    text: "a date or time is not written in a form PostgreSQL reads",
    types: /^(?:date|time|timestamp|interval)/,
    noun: "date and time",
  },
  "22008": {
    text: "a date or time that does not exist, such as 2024-02-30",
    types: /^(?:date|time|timestamp|interval)/,
    noun: "date and time",
  },
  "22021": {
    text: "text holds a NUL byte or bytes that are not UTF-8, which PostgreSQL cannot store",
    types: /^(?:text|varchar|char|character|bpchar|citext)/,
    noun: "text",
  },
};

/** SQL columns of `table` that hold a tenancy key. */
function tenantColumns(
  schema: MapPostgresErrorSchema | undefined,
  table: string | undefined,
): readonly string[] {
  if (schema?.tenancy === undefined || table === undefined) return [];
  const keys = schema.tenancy.keys ?? [schema.tenancy.key];
  for (const item of Object.values(schema.model)) {
    if (item.sql !== table) continue;
    return item.columns.filter((column) => keys.includes(column.field)).map((column) => column.sql);
  }
  return [];
}

function isTenantColumn(
  schema: MapPostgresErrorSchema | undefined,
  table: string | undefined,
  column: string,
): boolean {
  return tenantColumns(schema, table).includes(column);
}

/**
 * A foreign key the tenant guard widened: its columns include a tenancy key.
 *
 * The referenced row can exist for another tenant, so the database cannot tell
 * "missing" from "not yours", and the body must not name the guarded key.
 */
function tenantGuard(
  schema: MapPostgresErrorSchema | undefined,
  table: string | undefined,
  columns: readonly string[],
): boolean {
  const tenants = tenantColumns(schema, table);
  return columns.some((column) => tenants.includes(column));
}

function place(table: string | undefined, columns: readonly string[]): string | undefined {
  if (table === undefined && columns.length === 0) return undefined;
  if (table === undefined) return columns.join(", ");
  if (columns.length === 0) return table;
  if (columns.length === 1) return `${table}.${columns[0] ?? ""}`;
  return `${table} (${columns.join(", ")})`;
}

function labelOf(kind: ErrorKind): string {
  switch (kind) {
    case "unique":
      return "Unique violation";
    case "not_null":
      return "Not-null violation";
    case "check":
      return "Check violation";
    case "foreign_key":
      return "Foreign key violation";
    case "exclusion":
      return "Exclusion violation";
    case "conflict":
      return "Conflict";
    case "invalid":
      return "Invalid value";
    case "serialization":
      return "Serialization failure";
    case "deadlock":
      return "Deadlock";
    case "lock_timeout":
      return "Lock timeout";
    case "timeout":
      return "The call timed out";
    case "cancelled":
      return "The call was cancelled";
    case "unavailable":
      return "The database is unavailable";
    case "outcome_unknown":
      return "The commit outcome is unknown";
    case "read_only":
      return "The database is read-only";
    case "schema_drift":
      return "The database schema does not match this build";
    case "not_found":
      return "No row was found";
    case "not_unique":
      return "More than one row was found";
    case "forbidden":
      return "The operation is forbidden";
    case "driver":
      return "Driver error";
  }
}
