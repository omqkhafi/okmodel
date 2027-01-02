import { POSTGRES_FLOOR, uuidv7NeedsPostgres } from "../../dialects/pg/floor.js";
import { RAW_STALE } from "../../dialects/pg/raw-lock.js";
import { WARNING_RULES, type WarningRule } from "../../runtime/warnings/catalog.js";
import type { CliEscapeHatch, CliSafeAlternative } from "./shape.js";

/**
 * Doctor text for every OKM code in spec §21.
 *
 * This module is not on the runtime entry. A process that never explains a
 * code does not load it. Titles stay short. The summary and the fix are the
 * page `okm doctor <code>` will print.
 */

/** One code in the error registry. */
export type ErrorDoc = {
  /** Spec code, for example `OKM1020`. */
  readonly code: string;
  /** Short name. */
  readonly title: string;
  /** What went wrong. Never names a bypass. */
  readonly summary: string;
  /** The primary remedy. Never names a bypass. */
  readonly fix: string;
  /** Remedies that do not bypass the check. */
  readonly safeAlternatives?: readonly CliSafeAlternative[];
  /** Bypasses. A comment or a call requires a human-written reason. A flag takes none. */
  readonly escapeHatches?: readonly CliEscapeHatch[];
  /** Kebab-case id. Set on OKM2xxx and OKM3xxx advice. */
  readonly rule?: string;
  /** Development default before a project overrides it. */
  readonly defaultLevel?: WarningRule["defaultLevel"];
  /** Seriousness. The level is separate and can be changed. */
  readonly severity?: WarningRule["severity"];
  /** When the rule runs. */
  readonly phase?: WarningRule["phase"];
  /** Static query shape, or a later observation. */
  readonly evidence?: WarningRule["evidence"];
  /** Front-matter `since`. Absent means `0.9`. */
  readonly since?: string;
};

/**
 * One safe alternative on a code's page.
 *
 * @param code - Spec code
 * @param text - What to do instead
 * @returns The alternative, pointing at `#page`
 */
function alt(code: string, text: string): CliSafeAlternative {
  return { text, docs: `docs/errors/${code}.md#page` };
}

/** A command-line flag, such as `--allow-blocking`. `-- okm-allow` is a comment, not a flag. */
const FLAG = /^--[a-z]/;

/**
 * One escape hatch. A comment or a call takes a human-written reason. A flag (`--allow-blocking`,
 * `--allow-protected`, `--allow-contract-gap`, `--allow-pooler`) is a boolean for one invocation and takes none.
 *
 * @param code - Spec code
 * @param name - Hatch the page names, kept out of `fix`
 * @returns The hatch, pointing at `#escape`
 */
function hatch(code: string, name: string): CliEscapeHatch {
  return { name, requiresHumanReason: !FLAG.test(name), docs: `docs/errors/${code}.md#escape` };
}

/**
 * Every OKM code spec §21 names, in numeric order.
 *
 * OKM1111 is a dynamic call the driver's capabilities do not allow.
 */
export const ERROR_DOCS: readonly ErrorDoc[] = [
  {
    code: "OKM1012",
    title: "Trait field conflict",
    summary: "A trait added a field that the table already declares.",
    fix: "Rename the table field or drop the trait that introduces it. The error names both.",
  },
  {
    code: "OKM1020",
    title: "Unknown table",
    summary: "A table, dependency, or catalog object is missing or does not match its identity.",
    fix: "Use a name that is in the schema. The error lists the accepted names and a nearest-name hint when one is close. When the message says the catalog compiler is not in the bundle, queries and mapped constraint errors do not need armCatalog(). Call armCatalog() from okmodel/pg/catalog only before reading schema().catalog in a bundle that has no compiler file.",
  },
  {
    code: "OKM1021",
    title: "Foreign key target",
    summary:
      "A foreign key is missing its target table or column, or the target is ambiguous. Use foreignKeys for a composite key.",
    fix: "Name the referenced table and columns with foreignKeys or references(). The error lists the columns that exist on the target.",
  },
  {
    code: "OKM1022",
    title: "Foreign key type",
    summary: "A foreign key column and the column it references have different types.",
    fix: "Give both columns the same type. The error names the type that is accepted.",
  },
  {
    code: "OKM1023",
    title: "Duplicate name",
    summary:
      "Two catalog objects share an identity, two tables emit the same type name, or two fields of one table spell the same SQL name after casing.",
    fix: "Rename one of them, or name one with sqlName. Table names and emitted type names must be unique in the schema.",
  },
  {
    code: "OKM1024",
    title: "Table file not in schema",
    summary: "A table file is not passed to schema().",
    fix: "Add the file's table to the schema() call that okm check reads.",
  },
  {
    code: "OKM1026",
    title: "Dependency cycle",
    summary:
      "The catalog dependency graph contains a cycle, so objects cannot be ordered. A plan also refuses two objects that need each other and cannot be created in parts.",
    fix: "Break the cycle. For a plan, remove one of the two links the message names.",
  },
  {
    code: "OKM1027",
    title: "Unreadable catalog",
    summary: "The catalog document is malformed or uses a version this build cannot read.",
    fix: "Regenerate the catalog with this version of okmodel. Do not hand-edit the document.",
  },
  {
    code: "OKM1040",
    title: "Preset name collision",
    summary:
      "A preset uses the name of a client method or a reserved name, or a table and its traits (or two traits) define the same preset.",
    fix: "Rename the preset. The error names both sources when two define it.",
  },
  {
    code: "OKM1052",
    title: "Not archivable",
    summary: "archive or restore was called on a table that is not archivable.",
    fix: "Call it only on an archivable table. The methods are absent from the types of other tables.",
  },
  {
    code: "OKM1060",
    title: "Invalid definition",
    summary:
      "A column, table, schema, or trait definition holds a value this version cannot build: a bad length, precision, scale, array rank, interval qualifier, casing, or minPostgres, or an empty or repeated picklist or enum. A key the definition does not take is not this code: it is OKM1120.",
    fix: "Use a value the error lists as accepted. Pass snake or camel for casing, and set minPostgres to 15 or higher.",
  },
  {
    code: "OKM1101",
    title: "Find without limit",
    summary:
      "find, descendants, ancestors, page, or find().stream() was called without a limit, or a limit is above limits.max. connect({ limits }) can set a default for find, descendants, ancestors, page, and groupBy.",
    fix: "Pass a limit. A limit must not be above limits.max.",
    safeAlternatives: [
      alt("OKM1101", "Use page() with a cursor."),
      alt("OKM1101", "Set limits.find in connect for a default row count."),
    ],
    escapeHatches: [hatch("OKM1101", "all()")],
  },
  {
    code: "OKM1102",
    title: "Unfiltered write",
    summary:
      "A write has no predicate: its where is missing or empty. A where key set to undefined is refused as its own case.",
    fix: "Pass a predicate that names the rows.",
    escapeHatches: [hatch("OKM1102", "all()")],
  },
  {
    code: "OKM1104",
    title: "Upsert target",
    summary: "onConflict names columns that are not a unique constraint.",
    fix: "Set on to the columns of a unique constraint or the primary key.",
  },
  {
    code: "OKM1105",
    title: "Include without limit",
    summary:
      "A to-many include has no limit. connect({ limits: { include } }) sets a default for includes that name none.",
    fix: "Pass a limit on the include, or set limits.include in connect.",
    escapeHatches: [hatch("OKM1105", "all()")],
  },
  {
    code: "OKM1111",
    title: "Missing capability",
    summary:
      "The call needs something this driver cannot do: reserve one connection for tx(), or cancel a statement to honour a timeout. The message names which.",
    fix: "Use batch() for an atomic unit, remove timeout, or use a driver that declares the capability.",
  },
  {
    code: "OKM1120",
    title: "Option not accepted",
    summary:
      "A call was given an option it does not take, or a value an option does not take. Every unknown key is this code, in one sentence that names the call, the key, and the accepted set, with a did-you-mean when a name is within edit distance 2. That covers an unknown key on a read or write, connect(), table(), schema(), a table sub-object, a trait, a column builder, a routine, a view, an event preset, tx(), batch(), a watch or an observer, named(), listen, topology(), a migrate call, and the CLI config (a fleet target, a role, and every nested object), and a value such as a watch or partition option that is not what its function returns. A named `watch(name, ...)` takes the same refusal for a name that is empty or over 63 bytes, a handler object that is empty, has an unknown key, or combines `upsert` with `insert` or `update`, an option in the handler position, `ops` that is empty or unknown, and `from` that is not a `From` constant. The old `watch({ feed })` form is the same refusal. So is every form that was removed when the handler became the last argument: `watch(handler, options)`, `watch(query, handler)` and `watch(query, options, handler)` with find keys at the top level, `watch` with options and no handler, and `listen(db, channel, handler, options)`. A table `watch` takes `maxLag`, `throttle`, `signal`, `onError`, and `push`, and nothing else; the find options of a live query go under `query`. `until` takes one object with `query`, `timeout`, and `signal`. A duration is a number of milliseconds or digits and `ms`, `s`, `m`, `h`, or `d`. A renamed option (`every` on watch, the two-argument `until`, partition `every`/`from`/`at`/`keep`/`count`, sequence `at`/`by`/`from`, `reference`, `stream({ batch })`, `schema` on fn, view, and extension, and the `Ms` suffixes) is the same refusal, and the fix names the new one. The same refusal covers a renamed builder, a bare string where a sql fragment is required, an expression passed as where, and a statement body that is not `statements()`. A truncate with no `truncate` handler and no `truncate: false` ends the subscription with it. A boolean option takes only `true` or `false`, and an enum option names its accepted values. The message names the key. The fix lists the accepted set and the closest name when one is close. A custom role whose name is within a typo of a reserved role key is refused too, and the fix names the reserved key. connect() also takes the options of its driver, and it does not check those: a mistyped driver option is ignored, not refused. `raw` with `countOnly` takes the same refusal for a type outside the parameter types, a list whose length is not the fragment's parameter count, a cast that differs from the declared type, and a class passed beside `countOnly`.",
    fix: "Use one of the accepted options the fix lists, or the closest name when it shows one, and pass the value that option takes. The fix on each refusal names what to pass.",
  },
  {
    code: "OKM1121",
    title: "Object as value",
    summary:
      "A value has the wrong shape: a plain object where a field takes a scalar, or an or() branch with no predicate.",
    fix: "For a field, pass a scalar and wrap a json value with eq. For or(), pass one array of non-empty predicates: or([a, b]).",
  },
  {
    code: "OKM1122",
    title: "Bad identifier",
    summary:
      "An identifier is empty, too long, contains NUL or another control character, or is a table, index, or constraint name that is an unquoted reserved word. A column, a function, a procedure, and a function argument may be named with a reserved word.",
    fix: "Use a shorter name without control characters. Quote is not accepted here. The error names the rule that failed.",
  },
  {
    code: "OKM1123",
    title: "Hidden field allowlist",
    summary: "A hidden field was added to a filter or sort allowlist.",
    fix: "Remove the hidden field from the allowlist. Hidden fields stay out of caller filters and sorts.",
  },
  {
    code: "OKM1124",
    title: "Operator mismatch",
    summary: "An operator does not apply to the column type.",
    fix: "Use an operator the error lists for that column type. Search needs a column built for search, not a plain text column.",
  },
  {
    code: "OKM1125",
    title: "Bad SQL fragment",
    summary:
      "A composed fragment is empty, unbalanced, includes a backslash, or interpolates a value it cannot bind. A select fragment that is not a number, and an invalid Date, are the same code.",
    fix: "Interpolate a string, number, boolean, null, Date, ident(name), fragment.column, or another fragment. A Date is bound as timestamptz. An invalid Date is refused. Keep parentheses and quotes balanced. Pass a value that needs a backslash as an interpolation. A select fragment is a numeric expression named with as().",
  },
  {
    code: "OKM1126",
    title: "Parameter limit",
    summary:
      "The finished statement has more than 65,533 parameters. The limit is for the whole statement (filters, inList, limit, values), not for inList alone. It matches postgres.js (which refuses at 65,534) so OKM1126 fires before that driver's MAX_PARAMETERS_EXCEEDED.",
    fix: "Chunk the work, or filter with = any(array) instead of a long inList.",
  },
  {
    code: "OKM1127",
    title: "Relation order with distinct",
    summary: "orderBy on a relation is not available with distinct.",
    fix: "Order by a column of this table, or drop distinct.",
    since: "0.10",
  },
  {
    code: "OKM1128",
    title: "Relation order in aggregate",
    summary: "orderBy on a relation is not available in aggregate.",
    fix: "Order by a groupBy field, count, or a select name.",
    since: "0.10",
  },
  {
    code: "OKM1129",
    title: "Undefined in a write filter",
    summary:
      "An update, delete, archive, restore, or the key of an upsert has a where key whose value is undefined, at any depth: in and, or, not, or an operator value. A read drops such a key, so the write would reach more rows than the filter names. Nothing reached the database.",
    fix: "Pass a value for the key, or leave the key out of where. A read keeps its rule: undefined adds no predicate.",
    escapeHatches: [hatch("OKM1129", "all()")],
    since: "0.12",
  },
  {
    code: "OKM1130",
    title: "Cursor order",
    summary:
      "A cursor was reused with a different orderBy than the one that created it, or is not a cursor page() returned. page() appends the primary key in the direction and nulls placement of the last orderBy column.",
    fix: "Request the next page with the same orderBy and the exact next value the previous page returned. The cursor encodes that order. Start again from the first page, without after, when the cursor came from another order.",
  },
  {
    code: "OKM1131",
    title: "Cannot resolve outcome",
    summary:
      "connect({ tx: { onLostCommit: LostCommit.resolve } }) or tx({ onLostCommit: LostCommit.resolve }) names a driver that has no way to ask the server whether a COMMIT landed after its connection was lost. The message names the driver. postgres.js, node-postgres, Bun.sql and PGlite take the option; Neon does not.",
    fix: "Leave outcome out and give the write an idempotency key, or use a driver that resolves. A lost COMMIT stays outcome_unknown (OKM1401) without the option.",
    since: "0.12",
  },
  {
    code: "OKM1190",
    title: "Safety violation",
    summary:
      "A query composition broke a core invariant. violations lists every broken rule in stable order.",
    fix: "Change the contribution named on the first violation.",
    escapeHatches: [
      hatch("OKM1190", "unscoped()"),
      hatch("OKM1190", "all()"),
      hatch("OKM1190", "trusted()"),
      hatch("OKM1190", "allow"),
    ],
  },
  {
    code: "OKM1200",
    title: "Validation failed",
    summary:
      "A write or a standalone check failed a validation rule. issues lists each path and message key.",
    fix: "Fix the fields named in issues. Each issue message is a key, not display text.",
  },
  {
    code: "OKM1203",
    title: "JSON Schema target not supported",
    summary:
      "jsonSchema.input or jsonSchema.output was called with a target other than draft-2020-12, draft-07, or openapi-3.0.",
    fix: "Pass { target } as draft-2020-12, draft-07, or openapi-3.0.",
  },
  {
    code: "OKM1210",
    title: "Codec rejected a value",
    summary:
      "A codec refused a value: not numeric text, not ISO-8601 date or time text, not a valid Date or Temporal value, or the wrong shape. connect() also uses it for a temporal column on a runtime with no Temporal global.",
    fix: 'Pass a value the error lists as accepted. For a missing Temporal global, use Node 26+ or Bun 1.4+, assign a polyfill to globalThis.Temporal before connect(), or keep strings with defaults: { time: "iso" }.',
  },
  {
    code: "OKM1401",
    title: "Outcome unknown",
    summary:
      "A commit or batch was sent and its result never arrived, so the write may or may not have happened.",
    fix: "Check whether the write landed, using an idempotency key, before retrying. This error is never retried automatically.",
  },
  {
    code: "OKM1402",
    title: "Write outcome unknown",
    summary:
      "A single write statement was sent and the connection was lost before its result arrived, so the row may or may not have been written. A read, and a failure before the statement was sent, stay unavailable.",
    fix: "Check whether the write landed, using an idempotency key, before retrying. This error is never retried automatically.",
    since: "0.12",
  },
  {
    code: "OKM1403",
    title: "Outcome unknown, check failed",
    summary:
      "tx({ onLostCommit: LostCommit.resolve }) lost its connection after COMMIT was sent and could not ask the primary whether it committed: the check connection failed three times within two seconds. The transaction may or may not have committed. Kind outcome_unknown, never retried.",
    fix: "Check whether the write landed, using an idempotency key, before retrying. The check connection is a fresh one to the same URL the client was opened with, so a primary that is down, a firewall or a pooler that refuses a second login explains it.",
    since: "0.12",
  },
  {
    code: "OKM1510",
    title: "Unsafe migration",
    summary:
      "A migration has an unresolved lint error, or an override with an empty reason or a code no statement in the step triggered.",
    fix: "Change the statement to the safe form the finding names. okm generate writes an acknowledged override as a line above the step: it asks in a terminal, or takes --ack CODE=<reason> without one. The code must be one that a statement in the step triggered, and the reason must not be empty.",
    escapeHatches: [hatch("OKM1510", "-- okm-allow")],
  },
  {
    code: "OKM1511",
    title: "Drop table",
    summary: "A statement drops a table. The rows and anything that reads them are gone.",
    fix: "Stop reading the table in an expand migration, then drop it in a later contract.",
    escapeHatches: [hatch("OKM1511", "-- okm-allow")],
  },
  {
    code: "OKM1512",
    title: "Drop column",
    summary: "A statement drops a column. Stored values and the code that reads them are gone.",
    fix: "Stop reading the column in an expand migration, then drop it in a later contract.",
    escapeHatches: [hatch("OKM1512", "-- okm-allow")],
  },
  {
    code: "OKM1513",
    title: "Drop enum",
    summary: "A statement drops an enum that columns or code may still depend on.",
    fix: "Move every column off the enum first. A plan that replaces the enum (--replace) already moves its columns onto the new type before it drops the old one; acknowledge that drop with --ack OKM1513=<reason>.",
    escapeHatches: [hatch("OKM1513", "-- okm-allow")],
  },
  {
    code: "OKM1514",
    title: "Drop domain",
    summary: "A statement drops a domain that columns or code may still depend on.",
    fix: "Move every column off the domain first.",
    escapeHatches: [hatch("OKM1514", "-- okm-allow")],
  },
  {
    code: "OKM1515",
    title: "Drop function",
    summary: "A statement drops a function that queries or triggers may still call.",
    fix: "Remove the callers in an expand migration, then drop the function.",
    escapeHatches: [hatch("OKM1515", "-- okm-allow")],
  },
  {
    code: "OKM1516",
    title: "Drop view",
    summary: "A statement drops a view that queries may still read.",
    fix: "Stop reading the view in an expand migration, then drop it.",
    escapeHatches: [hatch("OKM1516", "-- okm-allow")],
  },
  {
    code: "OKM1517",
    title: "Drop extension",
    summary:
      "A statement drops an extension. A dependent still in the catalog is refused before this finding.",
    fix: "Confirm nothing outside the catalog uses the extension.",
    escapeHatches: [hatch("OKM1517", "-- okm-allow")],
  },
  {
    code: "OKM1518",
    title: "Drop materialized view",
    summary: "A statement drops a materialized view and the rows it stores.",
    fix: "Stop reading the view in an expand migration, then drop it.",
    escapeHatches: [hatch("OKM1518", "-- okm-allow")],
  },
  {
    code: "OKM1519",
    title: "Rename column",
    summary: "A statement renames a column. Existing queries still use the old name.",
    fix: "Add the new column, backfill, and switch readers before dropping the old name.",
    escapeHatches: [hatch("OKM1519", "-- okm-allow")],
  },
  {
    code: "OKM1520",
    title: "Schema drift",
    summary: "The database has drifted past what an expand migration can repair.",
    fix: "Inspect the diff and repair the database, or generate a migration that matches the drift.",
  },
  {
    code: "OKM1521",
    title: "Snapshot mismatch",
    summary: "Provisioning from the snapshot does not match the replayed migration history.",
    fix: "Regenerate the snapshot from the history. okm migrate verify --provision is the command that reports this.",
  },
  {
    code: "OKM1522",
    title: "Apply lock held",
    summary: "Another command holds the apply lock for this database.",
    fix: "Wait for that command to finish. Do not start another writer against this database.",
  },
  {
    code: "OKM1523",
    title: "Rename table",
    summary: "A statement renames a table. Existing queries still use the old name.",
    fix: "Create the new table, backfill, and switch readers before dropping the old name.",
    escapeHatches: [hatch("OKM1523", "-- okm-allow")],
  },
  {
    code: "OKM1524",
    title: "Column type change",
    summary:
      "A statement changes a column type. Existing readers and writers may not accept the new type.",
    fix: "Add a new column, backfill, and switch readers before dropping the old one.",
    escapeHatches: [hatch("OKM1524", "-- okm-allow")],
  },
  {
    code: "OKM1525",
    title: "Required column",
    summary: "A statement adds a NOT NULL column with no default to a table that already has rows.",
    fix: "Pass --fill table.column=<expression> to okm generate, or give the column a constant .default(). A file that already ran on a shared target stays as it is: write a new migration that adds the column nullable (or with a default), fills it, then makes it required.",
    escapeHatches: [hatch("OKM1525", "-- okm-allow")],
  },
  {
    code: "OKM1526",
    title: "Drop default",
    summary: "A statement removes a column default. Writers that omitted the column will fail.",
    fix: "Update writers to send the column, then drop the default.",
    escapeHatches: [hatch("OKM1526", "-- okm-allow")],
  },
  {
    code: "OKM1527",
    title: "Shrink length",
    summary:
      "A statement shortens a character length. Values longer than the new limit no longer fit.",
    fix: "Shorten the stored values first, or keep the old length.",
    escapeHatches: [hatch("OKM1527", "-- okm-allow")],
  },
  {
    code: "OKM1528",
    title: "Unique constraint",
    summary:
      "A statement adds a unique or primary-key constraint on a table that already has rows.",
    fix: "Deduplicate the rows first.",
    escapeHatches: [hatch("OKM1528", "-- okm-allow")],
  },
  {
    code: "OKM1529",
    title: "Unique index",
    summary: "A statement creates a unique index on a table that already has rows.",
    fix: "Deduplicate the rows first.",
    escapeHatches: [hatch("OKM1529", "-- okm-allow")],
  },
  {
    code: "OKM1530",
    title: "Ambiguous rename",
    summary: "A rename could match more than one object.",
    fix: "Declare the rename explicitly so the plan has one pairing.",
  },
  {
    code: "OKM1531",
    title: "Validating check",
    summary: "A statement adds or validates a check against rows already stored.",
    fix: "Add the check NOT VALID, repair the rows, then validate it.",
    escapeHatches: [hatch("OKM1531", "-- okm-allow")],
  },
  {
    code: "OKM1532",
    title: "Validating foreign key",
    summary: "A statement adds or validates a foreign key against rows already stored.",
    fix: "Add the foreign key NOT VALID, repair the rows, then validate it.",
    escapeHatches: [hatch("OKM1532", "-- okm-allow")],
  },
  {
    code: "OKM1533",
    title: "Narrowing type",
    summary:
      "A statement narrows a numeric or integer type. Values outside the new range no longer fit.",
    fix: "Rewrite the values into the new range first.",
    escapeHatches: [hatch("OKM1533", "-- okm-allow")],
  },
  {
    code: "OKM1534",
    title: "Index locks",
    summary: "A statement creates an index on an existing table without CONCURRENTLY.",
    fix: "Create the index with CREATE INDEX CONCURRENTLY, outside a transaction. The planner does this on an existing table.",
  },
  {
    code: "OKM1535",
    title: "Check without NOT VALID",
    summary: "A statement adds a check on an existing table without NOT VALID.",
    fix: "Add the check NOT VALID, then validate it in its own step. The planner does this on an existing table.",
  },
  {
    code: "OKM1536",
    title: "Foreign key without NOT VALID",
    summary: "A statement adds a foreign key on an existing table without NOT VALID.",
    fix: "Add the foreign key NOT VALID, then validate it in its own step. The planner does this on an existing table.",
  },
  {
    code: "OKM1537",
    title: "Set not null",
    summary: "A statement sets NOT NULL on a column that already exists.",
    fix: "Add CHECK (column IS NOT NULL) NOT VALID, validate it, then SET NOT NULL and drop the check. The planner does this on an existing column.",
  },
  {
    code: "OKM1538",
    title: "Type rewrite",
    summary:
      "A statement changes a column type in a way that rewrites the table. Binary-coercible changes, varchar widening, varchar to text, a numeric precision increase at the same scale, a precision increase on timestamp, timestamptz, time, timetz, or interval, and a limit increase on a varbit do not.",
    fix: "okmodel does not write a safe form for a rewriting type change, and there is no okm migrate type-change command. Use five migrations: add a new column, backfill it, keep both columns written, switch the readers, then drop the old column. The recipe is on the Type change page. An in-place ALTER COLUMN TYPE is also OKM1524, which needs a reason.",
  },
  {
    code: "OKM1539",
    title: "Timestamp without time zone",
    summary:
      "A column is timestamp without time zone. The instant depends on the session time zone.",
    fix: "Use timestamptz.",
  },
  {
    code: "OKM1540",
    title: "varchar length",
    summary:
      "A column is varchar(n). text stores the same values without a length limit in the type.",
    fix: "Use text, and check the length in the application when one is required.",
  },
  {
    code: "OKM1541",
    title: "Picklist removal",
    summary: "A picklist or enum value was removed and the replacement was not given.",
    fix: "Pass --replace <table>.<column>.<old>=<new>, or =null on a nullable column. The replacement must be in the new list.",
  },
  {
    code: "OKM1542",
    title: "Data statement",
    summary:
      "A migration contains a data statement outside backfill(), or a DO or CALL whose body is not analysed.",
    fix: "Move insert, update, delete, merge, and truncate into backfill(). DO and CALL are refused because the body is not analysed.",
    escapeHatches: [hatch("OKM1542", "-- okm-allow")],
  },
  {
    code: "OKM1543",
    title: "serial column",
    summary: "A column uses serial or a nextval default. Identity is the form this repo generates.",
    fix: "Use an identity column generated always.",
  },
  {
    code: "OKM1544",
    title: "json column",
    summary: "A column is json. jsonb is available and stores the same documents in binary.",
    fix: "Use jsonb.",
  },
  {
    code: "OKM1545",
    title: "Identity not always",
    summary: "An identity column is generated by default. The repo default is generated always.",
    fix: "Declare the identity as generated always.",
  },
  {
    code: "OKM1546",
    title: "Backfill key",
    summary: "A backfill step targets a table that has no primary key.",
    fix: "Add a primary key. A backfill walks that key and does not scan the table.",
  },
  {
    code: "OKM1547",
    title: "History differs",
    summary:
      "Replaying a migration does not match its stored catalog, or the file was generated from a different parent than the previous migration.",
    fix: "Regenerate the migration from the previous catalog so the SQL and the stored catalog describe the same schema.",
  },
  {
    code: "OKM1548",
    title: "Previous catalog",
    summary:
      "An expand migration drops or changes a table, column, constraint, or type the previous catalog relies on, or two migration files share one number: they were generated from the same parent and one does not contain what the other changed. A target provisioned from one sibling's head never ran the other, so apply refuses it too.",
    fix: "Keep every table, column, constraint, and type the previous catalog relies on, or classify the migration as contract. For two files with one number, keep the file that already ran on a target (the message names it; with no history, the first by name), delete the other file and its catalog, then write the migration again with okm generate. After merging two generate branches, make schema.ts declare both changes, then rebuild the catalog with okm build. When each file ran on a different target, delete neither; bring those targets to one history with a forward migration written by hand.",
  },
  {
    code: "OKM1549",
    title: "Stale head",
    summary: "The last migration's catalog does not match the schema.",
    fix: "okm generate writes the next migration.",
  },
  {
    code: "OKM1550",
    title: "Row-level security weakened",
    summary:
      "A statement disables row-level security, drops or widens a policy, grants BYPASSRLS, or changes the owner of a tenant table.",
    fix: "Remove the statement.",
    escapeHatches: [hatch("OKM1550", "-- okm-allow")],
  },
  {
    code: "OKM1551",
    title: "Transaction control in a step",
    summary:
      "A step contains COMMIT, ROLLBACK, or other transaction control, including inside a DO body. A function or procedure body is not this.",
    fix: "Remove the transaction control. okm migrate verify replays one transaction and rolls it back.",
    escapeHatches: [hatch("OKM1551", "-- okm-allow")],
  },
  {
    code: "OKM1552",
    title: "Reprinted declaration",
    summary:
      "A domain check or a LANGUAGE sql function body is stored differently from the text in the migration catalog.",
    fix: "Write the check or the body the way Postgres prints it. The warning does not fail apply or migrate verify. A reprinted domain check is sealed before the OKM1547 plan.",
    escapeHatches: [hatch("OKM1552", "-- okm-allow")],
  },
  {
    code: "OKM1553",
    title: "Step needs a human",
    summary:
      "A committed step failed and the probe cannot tell whether it is applied. Apply leaves it until someone decides.",
    fix: "Inspect the database. Record the step as applied when the change is in place, or mark it for another attempt. okm migrate resolve takes the step id from okm migrate status.",
  },
  {
    code: "OKM1554",
    title: "Step is not applied",
    summary: "Resolve refused to record the step because the database does not show it applied.",
    fix: "Finish the change in the database, or mark the step for another attempt.",
  },
  {
    code: "OKM1555",
    title: "Unverified step",
    summary: "Resolve refused to record the step because this kind has no probe.",
    fix: "Confirm the change in the database, then record the step with explicit acceptance.",
  },
  {
    code: "OKM1556",
    title: "Step statement changed",
    summary: "The migration file's statement changed after the committed step started.",
    fix: "Restore the statement that started, or replace the file only after the database matches it.",
  },
  {
    code: "OKM1557",
    title: "Step cannot be made re-runnable",
    summary:
      "A committed step has no built-in probe and no declared probe, so a failure cannot tell whether the change is already in place.",
    fix: "Declare one read-only SELECT that returns a single boolean, true when the change is already in place, or keep the step inside the migration transaction.",
    escapeHatches: [hatch("OKM1557", "-- okm-allow")],
  },
  {
    code: "OKM1558",
    title: "Invalid probe",
    summary:
      "A probe is empty, is not one read-only SELECT, has more than one statement, or is declared on a step that stays inside a transaction.",
    fix: "Write one read-only SELECT that returns a single boolean, and put it on a step that cannot share a transaction.",
    escapeHatches: [hatch("OKM1558", "-- okm-allow")],
  },
  {
    code: "OKM1559",
    title: "Lowering refused",
    summary:
      "The dialect returned no statement for a change, a statement with no SQL, or a class that does not match the step kind.",
    fix: "The lowering for that change has to return at least one statement, and the class has to match the kind.",
  },
  {
    code: "OKM1560",
    title: "Stored rows fail a constraint",
    summary:
      "A new or validated foreign key has stored rows with no parent, or a new or validated check has stored rows that fail it. The migration would stop at its validate step.",
    fix: "Repair or delete the rows the message lists, then plan or apply again. okm migrate apply counts the rows again before its first step and changes nothing while any remain.",
  },
  {
    code: "OKM1601",
    title: "Stale typed SQL",
    summary: RAW_STALE.summary,
    fix: RAW_STALE.fix,
  },
  {
    code: "OKM1602",
    title: "Bad typed SQL",
    summary:
      "A raw statement is not one select or one write the checker can classify, was not built with fragment`...`, has two result columns that share a name, or a typed raw call passed the wrong number of parameters.",
    fix: "Start the statement with select, insert, update, or delete. with is a write when it contains insert, update, delete, or merge. Give result columns distinct names. Pass one value per $n placeholder.",
  },
  {
    code: "OKM1603",
    title: "Raw SQL is not static",
    summary: "raw SQL must be a static string.",
    fix: "Pass a string literal or a template literal with no substitutions as the SQL.",
  },
  {
    code: "OKM1605",
    title: "Stale typed SQL entry",
    summary: "A typed SQL lock entry is no longer called from the source.",
    fix: "okm raw sync writes the lock and the generated types. Commit both.",
  },
  {
    code: "OKM1701",
    title: "Tenant context missing",
    summary: "A tenant table was used on a client that has no tenant context.",
    fix: "Open the client with for() before reading or writing that table.",
    escapeHatches: [hatch("OKM1701", "unscoped()")],
  },
  {
    code: "OKM1702",
    title: "Unverifiable tenant SQL",
    summary:
      "Raw SQL on a tenant table cannot prove the tenant predicate. A raw write is this. A raw read that does not select the primary key with ident is this. Every raw form on a client of a schema with tenancy is this when it did not go through trusted() or an explicit escape hatch: a typed raw call, raw(db, sql, params), class raw, and countOnly. readSql() on a column or composite tenancy is this too, unless the client went through the cross-tenant escape hatch.",
    fix: 'Use update or delete, or select the primary key with ident(name). For a raw call on a tenant schema, use the table API, or pass trusted(client, "reason") to send the SQL without a tenant predicate on purpose. For readSql(), use rlsTenancy, or see the escape hatches.',
    escapeHatches: [hatch("OKM1702", "unscoped()"), hatch("OKM1702", "trusted()")],
  },
  {
    code: "OKM1703",
    title: "Escape hatch refused",
    summary:
      "A cross-tenant read was refused. Either the session's hatch list does not include the caller's kind, or the table is declared with the cross-tenant read turned off. On a column or composite tenancy, readSql() is refused too while any table is declared so. The error is kind forbidden with reason hatch, and fields() has the hatch and the kind. Nothing reached the database.",
    fix: "Call the hatch only from a caller whose kind the session lists, with db.with({ kind }) first. A table declared with the read turned off has none: use for({ tenantId }).",
  },
  {
    code: "OKM1704",
    title: "Tenant key change",
    summary: "An update tried to change the tenant key.",
    fix: "Remove the tenant key from the update. Moving a row between tenants is not an update.",
  },
  {
    code: "OKM1705",
    title: "Global references tenant",
    summary: "A global table references a tenant table.",
    fix: "Drop the reference, or make the referencing table a tenant table.",
  },
  {
    code: "OKM1706",
    title: "Tenant index",
    summary:
      'An index on a tenant table does not lead with the tenant key, and the schema is not prefixing indexes. Prefixing is on unless indexes: false or tenantIndexes: false. index().global("reason") is the opt-out that does not raise this.',
    fix: 'Put the tenant key first, or leave indexes on so the schema adds it. index().global("reason") opts one index out. A using tail is not prefixed by putting the key first or by leaving indexes on. index().global("reason") is the option that works for it.',
  },
  {
    code: "OKM1707",
    title: "RLS role",
    summary:
      "A scoped call under rls ran as a role that owns the tenant tables, is a superuser, or has BYPASSRLS. The reason field says which. An owner can turn row-level security off or change the policies, and FORCE ROW LEVEL SECURITY only applies them until it does. The message names the endpoint.",
    fix: "Connect as a role that is not the table owner, a superuser, or BYPASSRLS. Grant that role the table privileges it needs and keep the owner for migrations.",
  },
  {
    code: "OKM1708",
    title: "RLS policy",
    summary:
      "A scoped call under rls found a tenant table whose row-level security is missing, not forced, or whose policies are not the ones okm generate emits. The message names the table and the endpoint.",
    fix: "Restore the policies okm generate emits for this rls schema.",
  },
  {
    code: "OKM1709",
    title: "Session setting",
    summary:
      "A sessionSettings() declaration or a db.with() value is not accepted: a name without a dot, a name that starts with a setting okm reserves for tenancy or is a built-in setting, a type that is not text, uuid, int, bool, or text[], a value of the wrong type, an unknown key, or a required key that is missing. A client with a required setting refuses every statement until db.with() gives it. Nothing reached the database.",
    fix: "Declare names like app.user_id, pass each value as its declared type, and call db.with({ ... }) with every required key before the first query.",
  },
  {
    code: "OKM1710",
    title: "Session key table",
    summary:
      "A signed session found the table of signing keys unsafe or absent. The reason field says which: readable (the session role can SELECT okm_session_keys or one of its columns, by a grant to it, to PUBLIC, or inherited), writable (it can INSERT, UPDATE, DELETE, or TRUNCATE it, or INSERT or UPDATE one of its columns), owner (it owns the table), member (it is a member of the owner), or missing (the table does not exist because okm migrate apply never ran). A role that reads or writes the keys can sign a context for any tenant. The check happens once per pool at startup. okm doctor --production and okm check make it before deploy. The message names the role and the table.",
    fix: "Revoke the grant or the membership the message names, so only the migration role reaches okm_session_keys. If the table is missing, apply the schema with okm migrate apply.",
  },
  {
    code: "OKM1711",
    title: "Read-only client",
    summary:
      "A client opened with connect({ readOnly }) was asked to write or to take SQL of its own: insert, update, upsert, delete, archive, restore, a write inside tx(), watch, listen, call(), batch(), raw, or trusted(). Nothing was sent. The operation field names the call.",
    fix: "Write with a client opened without readOnly. For an ad hoc read, call readSql() on the read-only client.",
  },
  {
    code: "OKM1712",
    title: "Read-only role can write",
    summary:
      "The startup check of a read-only client found a way to change data. The reason field says which: role-writable (the view role holds INSERT, UPDATE, DELETE, or TRUNCATE on a catalog table, or USAGE or UPDATE on a sequence of its schema), login-writable (the login holds one, directly, through PUBLIC, or inherited), or remote (the login can execute dblink or postgres_fdw functions, refused when readSql() is called).",
    fix: "Give the view role SELECT only. Grant a writing role to the login with no inheritance: grant <role> to <login> with inherit false, or on PostgreSQL 15 alter role <login> noinherit, then grant <role> to <login>. Revoke EXECUTE on dblink and postgres_fdw functions from PUBLIC.",
  },
  {
    code: "OKM1713",
    title: "Typed-in read refused",
    summary:
      "The server refused a readSql() statement: it was more than one command, it was not a query that fits a cursor, or it tried to write in a READ ONLY transaction. Nothing was changed. When the statement starts with INSERT, UPDATE, DELETE, or MERGE, the command field names it.",
    fix: "Pass one SELECT, WITH, VALUES, or TABLE statement that only reads. For one write, call writeSql() on a client opened with writeSql: true.",
  },
  {
    code: "OKM1714",
    title: "Typed-in write refused",
    summary:
      "writeSql() refused a statement, and nothing was kept. The reason field says which rule: command (it is not an INSERT, UPDATE, DELETE, or MERGE), statements (more than one), with (a WITH that writes), text (an open quote or parenthesis, a parameter, or a Unicode-escaped name), function (it calls set_config, or a function that runs a text it is given, such as query_to_xml or dblink), server (MERGE before PostgreSQL 17), expect (the write changed another count than the option expect, and was rolled back; the fields expected and affected hold both), or context (the role, the login, or a setting of the session was not what the session had set when the statement ended, so it was rolled back).",
    fix: "Pass one INSERT, UPDATE, DELETE, or MERGE, with the values in the text. A WITH in front may only read. For reason context, find the function or trigger that changes the setting and have it put the value back. For reason expect, preview the write again and pass the new count.",
  },
  {
    code: "OKM1924",
    title: "Policy declaration",
    summary:
      "A table policy or rls option is not accepted: the wrong command for using or check, a name the tenancy policies already use, a permissive policy on a tenant table, or rls lowering a forced tenant table. Nothing reached the database.",
    fix: "Give each policy one command, keep tenant policies restrictive, and do not turn off row security on an rlsTenancy table.",
  },
  {
    code: "OKM1938",
    title: "Policy function call",
    summary:
      "A policy calls a function with a typed fn() call, and schema({ functions }) does not declare that function. The policy would have no link to the function, so a plan could create it first, drop the function from under it, or fail on a database where the function is missing. Nothing reached the database.",
    fix: "Add the function to schema({ functions }), or write the call as sql text in the policy.",
  },
  {
    code: "OKM1925",
    title: "Policy cycle",
    summary:
      "A policy reads a table whose policies read it back, including a policy that reads its own table. PostgreSQL raises 42P17 when a non-bypass role runs that query. okm check refuses the schema first.",
    fix: "Break the cycle. Read the other table through a security definer function that does not read back.",
  },
  {
    code: "OKM1927",
    title: "Generated column swap",
    summary:
      "Changing a column between stored and virtual drops it and adds it again. An index or a constraint that still depends on the column would be lost. Nothing was planned.",
    fix: "Drop that index or constraint in the same change, or keep the column's storage.",
  },
  {
    code: "OKM1930",
    title: "Vector declaration",
    summary:
      "A vector or halfvec column, or its hnsw or ivfflat index, is outside what pgvector accepts. That is too many dimensions, a missing metric, or two indexes on the same column and metric. Nothing was planned.",
    fix: "Keep vector and halfvec at 16000 dimensions or fewer. hnsw allows 2000 for vector and 4000 for halfvec. ivfflat allows 2000. Use one index per column and metric.",
  },
  {
    code: "OKM1929",
    title: "Session roles",
    summary:
      "sessionSettings() was given a roles map before bindSessionRoles(). The roles config stays out of okmodel/session until that import. Nothing reached the database.",
    fix: "Import okmodel/session/role and call bindSessionRoles() before sessionSettings(..., { roles }).",
  },
  {
    code: "OKM1931",
    title: "Event trigger",
    summary:
      "An event trigger is not valid here: the function is the wrong shape, the event is login or a shared object, enableRls disagrees with rls: false, a role key is missing, a transition table is not allowed, or a session guard needs a direct URL.",
    fix: "Import okmodel/event, fix the function or the tag, or use a direct URL for the step.",
  },
  {
    code: "OKM1932",
    title: "Partition",
    summary:
      "A partition declaration cannot be planned. The key, the bounds, a hash count, or a conversion blocker is outside what PostgreSQL can change in place. Nothing was planned.",
    fix: "Keep the method and the key. Include every key column in the primary key. Drop inbound foreign keys and views before converting a plain table.",
  },
  {
    code: "OKM1933",
    title: "Fleet plan head",
    summary:
      "A database moved after the fleet plan was written, or the checkout migrations no longer match that plan. Apply did not start that target.",
    fix: "Write the fleet plan again with okm migrate plan --fleet --out, then apply that file.",
    since: "0.11",
  },
  {
    code: "OKM1934",
    title: "Watch push required",
    summary:
      "watch was started with push: required, and this URL cannot deliver notifications. The driver has no listen socket, LISTEN failed, or the delivery self-test received nothing. The subscription stopped.",
    fix: "Use a direct URL, or connect({ listen }) when the application URL is pooled. Omit push: required to poll.",
    since: "0.11",
  },
  {
    code: "OKM1935",
    title: "Watch feed resync",
    summary:
      "A watch feed cursor is behind the oldest retained change. The consumer did not skip ahead. Without onResync the subscription stops, the awaited subscription call rejects with this error, and onError receives it once.",
    fix: "Pass onResync and rebuild from the table, pass onResync: Resync.restart to continue from the retained floor, or raise keep so the cursor is still inside the retained window.",
    since: "0.11",
  },
  {
    code: "OKM1937",
    title: "Fill expression timeout",
    summary:
      "A --fill expression was still running on the target when the check reached its 2 s statement timeout. The check did not finish and nothing was written.",
    fix: "Pass an expression that is cheap for each row, such as a constant, now(), or a column of the same row.",
    since: "0.11",
  },
  {
    code: "OKM1943",
    title: "Driver test target",
    summary:
      "okm driver test was pointed at a database that holds migration history. The conformance cases create and drop their own tables, so the command refuses an application database. No case ran.",
    fix: "Point --url, or DATABASE_URL, at a scratch database. Create one with createdb, and drop it afterwards.",
    since: "0.11",
  },
  {
    code: "OKM1944",
    title: "Not a PostgreSQL URL",
    summary:
      "The target URL uses a scheme other than postgres or postgresql, for example mysql. okm supports PostgreSQL only, and it would connect to that URL's port as if it were Postgres. Nothing was connected.",
    fix: "Pass a postgres:// or postgresql:// URL for the target.",
    since: "0.11",
  },
  {
    code: "OKM1945",
    title: "Authentication failed",
    summary:
      "Postgres refused the user (SQLSTATE 28P01 or 28000): the password is wrong, the role does not exist, or the server does not allow that user from this host. The message names the user and never the password.",
    fix: "Check the user and the password in the database URL, and that the server allows that user from this host.",
    since: "0.11",
  },
  {
    code: "OKM1946",
    title: "PGlite pgvector missing",
    summary:
      "The schema declares the vector extension and the database is PGlite. PGlite does not ship pgvector in its contrib bundles. It comes from the separate package @electric-sql/pglite-pgvector, which is not installed, so PGlite cannot install the extension. Nothing was applied.",
    fix: "Install it with bun add @electric-sql/pglite-pgvector. Its PGlite peer must match the @electric-sql/pglite version you use.",
    since: "0.11",
  },
  {
    code: "OKM1947",
    title: "Bun too old",
    summary:
      "okmodel/pg/bun opened on a Bun older than 1.5.0. The adapter is tested from 1.5.0 and does not open below it. Nothing was connected.",
    fix: "Upgrade Bun to 1.5.0 or newer with bun upgrade, or use okmodel/pg/postgresjs or okmodel/pg/pg on this Bun.",
    since: "0.11",
  },
  {
    code: "OKM1951",
    title: "Provisioned from a file that is gone",
    summary:
      "The target's `okm_history` holds `provisioned@<id>` or `baselined@<id>`, and no migration file has that id. The mark stands for every file up to its id, so nothing says which files still need to be applied. Apply would replay the first file on a database that already has its objects. Nothing was applied.",
    fix: "Restore the file from version control. When the database already matches the head snapshot, okm migrate baseline records that instead. Do not delete a migration file a target was provisioned from.",
    since: "0.12",
  },
  {
    code: "OKM1952",
    title: "Lock wait gave up",
    summary:
      "okm migrate apply could not get the lock a step needs within `--lock-wait`. The message names the sessions that hold it (pid, application, state, age) and does not touch them. The step stays as written and nothing is recorded for it, so a later apply starts at the same step. The error is retryable.",
    fix: "Apply again with okm migrate apply when the holder is done. Steps committed earlier are not repeated. A step that rolled back with its transaction runs again. To wait longer, pass --lock-wait; to take one attempt at a time for longer, pass --lock-timeout. Ending a holding session is for a person to decide.",
    since: "0.12",
  },
  {
    code: "OKM1953",
    title: "Unknown migration class",
    summary:
      "A migration file has a -- class: value that is not expand, contract, or unclassified. The message names the file and the line.",
    fix: "Write expand, contract, or unclassified on that line.",
    since: "0.12",
  },
  {
    code: "OKM1954",
    title: "Applied file is missing",
    summary:
      "okm_history names a migration whose file is not in this checkout, and that id sorts before the last file that is. A file that sorts after every remaining file is the database being ahead of this checkout.",
    fix: "Restore that file, or check out the release that applied it.",
    since: "0.12",
  },
  {
    code: "OKM1955",
    title: "Migration is out of order",
    summary:
      "A pending migration sorts before one this database has already applied. Apply stops before that file.",
    fix: "Rename the file so it sorts after the last applied migration.",
    since: "0.12",
  },
  {
    code: "OKM1956",
    title: "Nested rollback undid outer work",
    summary:
      "A nested tx() rolled back while statements from its enclosing transaction ran beside it. Those statements ran inside the nested savepoint and were undone with it, so the enclosing tx() was rolled back instead of committing part of its work.",
    fix: "Await the nested tx() before using the enclosing client, or issue the statement on the client the nested callback received.",
    since: "0.12",
  },
  {
    code: "OKM1957",
    title: "Logical replication subscriber",
    summary:
      "The connected database is a logical-replication subscriber: pg_subscription has a row for it. OKModel does not support subscribers, so the first call of the client is refused. A topology replica that is a subscriber gets no reads, and a route to it is refused.",
    fix: "Connect to the publisher or to a physical standby of it, or drop the subscription from this database.",
    since: "0.12",
  },
  {
    code: "OKM1940",
    title: "Role missing",
    summary:
      'A migration statement names a role the server does not have, for example a policy `to: "app"`, a grant, or an owner. PostgreSQL stopped at that statement.',
    fix: "Declare the role in defineConfig({ roles }) and create it with okm roles apply, or create it with CREATE ROLE. Then apply again. Steps committed earlier are not repeated. A step that rolled back with its transaction runs again.",
    since: "0.11",
  },
  {
    code: "OKM1928",
    title: "Virtual column fill",
    summary:
      "A virtual generated column is becoming a plain column. The values were never stored, so the change needs an explicit fill. Nothing was planned.",
    fix: "Pass --fill table.column=<expression> for that column.",
  },
  {
    code: "OKM1926",
    title: "Forced count",
    summary:
      "A data probe or a backfill would count or update zero rows because the table forces row-level security and the role does not bypass it. okm refuses instead of reporting a silent zero.",
    fix: "Count as a role that is exempt from row-level security, or use the select policy rlsTenancy adds for a full-table count. A backfill under force needs an exempt role.",
  },
  {
    code: "OKM1923",
    title: "SET ROLE refused",
    summary:
      "SET LOCAL ROLE failed with 42501. The login role is not a member of the session role. The transaction was rolled back.",
    fix: "Grant the login role membership in the session role, with SET TRUE on PostgreSQL 16 and later.",
  },
  {
    code: "OKM1801",
    title: "Dialect mismatch",
    summary: "The schema dialect and the driver dialect are not the same.",
    fix: "Open the schema with the driver package that matches it.",
  },
  {
    code: "OKM1802",
    title: "Server version",
    summary: "The connected server is older than this schema's minPostgres.",
    fix: "Upgrade the server, or lower minPostgres to a major the server meets.",
  },
  {
    code: "OKM1803",
    title: "Postgres floor",
    summary: `The connected server is older than PostgreSQL ${String(POSTGRES_FLOOR)}.`,
    fix: `Upgrade the server to PostgreSQL ${String(POSTGRES_FLOOR)} or higher.`,
  },
  {
    code: "OKM1804",
    title: "Namespace needs a session",
    summary:
      "The catalog is in a schema other than public, and the driver is Neon over HTTP, where every statement is its own request. Statements name their schema, but raw SQL, a migration, and a function body still read the session search path, and no setting outlives a request.",
    fix: 'Connect with transport: Neon.ws from "okmodel/pg/neon", or use a driver that keeps a session.',
    since: "0.11",
  },
  {
    code: "OKM1805",
    title: "Client closed",
    summary:
      "A call was made after close(), or close() ran before the startup check settled and connected rejected. It was not sent, and the database is not down. Every driver, Neon and a topology included, raises this one code.",
    fix: "Open a new client with connect(), or move close() after the last call. Await connected before close(). This error is never retried.",
    since: "0.12",
  },
  {
    code: "OKM1806",
    title: "Decode setting",
    summary:
      "A session setting changes how Postgres prints a type this schema has, so a read would return wrong or refused values. DateStyle must be ISO when the schema has date or time columns, IntervalStyle must be postgres when it has interval columns, and extra_float_digits must be 1 or more when it has real or double precision columns. OKM pins DateStyle=ISO as a startup key and checks the three; it never sends SET.",
    fix: "Reset the setting where it is set: alter database <name> reset <setting>, or alter role <login> reset <setting>. Remove it from the connection URL, from options, and from a pooler connect query.",
    since: "0.12",
  },
  {
    code: "OKM1807",
    title: "Publication includes OKM table",
    summary:
      "A publication lists an okm_* table of the catalog schema. okm_changes, okm_cursors, okm_feed_floor, okm_feed_leases, and okm_meta belong to this database. A subscriber that receives them replays the wrong feed and the wrong catalog hash. okm check fails and does not change the publication.",
    fix: "Remove the okm_* tables from the publication: alter publication <name> drop table <schema>.<table>. List the application tables instead of FOR ALL TABLES.",
    since: "0.12",
  },
  {
    code: "OKM1808",
    title: "Subscription feeds a table",
    summary:
      "A logical subscription writes a table of the catalog schema. A logical subscriber applies rows without firing statement triggers, so watch gets no push there and the change feed gets no row. watch falls back to polling. okm check warns and changes nothing.",
    fix: "Watch the publisher, or let watch poll on the subscriber.",
    since: "0.12",
  },
  {
    code: "OKM1810",
    title: "Extension not declared",
    summary: "An extension builder was used but the extension is not declared on the schema.",
    fix: "Declare the extension next to the schema that uses it.",
  },
  {
    code: "OKM1811",
    title: "Extension unavailable",
    summary:
      "A declared extension is not installed on the server, or okm ext test found that a type, operator, function, or index method it declares is missing or has another signature.",
    fix: "Install the extension, or remove the declaration. okm doctor reports this against the connected server.",
  },
  {
    code: "OKM1812",
    title: "Feature version",
    summary:
      "A feature needs a newer PostgreSQL than minPostgres allows, or an extension version the server does not have. The message names the feature, the version it needs, and this schema's minimum.",
    fix: `Set minPostgres to the version the message names, or avoid the feature. ${uuidv7NeedsPostgres()} An extension pin names the version to install. Core features are never gated on an extension.`,
  },
  {
    code: "OKM1813",
    title: "Extension defined twice",
    summary: "The same extension definition was registered twice.",
    fix: "Keep one definition. A second copy fails at build.",
  },
  {
    code: "OKM1814",
    title: "Extension change refused",
    summary:
      "The plan would downgrade an extension, move a non-relocatable one, or drop one that still has dependents. An installed extension in another schema, or at another version than the pin, that the migration role cannot change is the same code. A NOSUPERUSER migration role that does not own the extension hits the same code when a step would alter that extension or one of its types.",
    fix: "Drop or move the dependents first. Postgres cannot lower an extension version. When the message says the role must be the owner, make the migration role the owner of the extension, or check as that owner. When it names an installed extension, apply the fix in the message.",
  },
  {
    code: "OKM1820",
    title: "View tenancy",
    summary: "A view over tenant tables does not expose the tenant key and is not marked global.",
    fix: "Expose the tenant key so the predicate can be applied, or declare global(reason).",
  },
  {
    code: "OKM1821",
    title: "Replace needs recreate",
    summary: "An incompatible replace would have to recreate dependents. CASCADE is never used.",
    fix: "Review the dependents the plan lists and recreate them explicitly.",
  },
  {
    code: "OKM1822",
    title: "Concurrent refresh",
    summary:
      "REFRESH CONCURRENTLY was declared without a unique index on plain columns. An expression index or a partial index does not qualify.",
    fix: "Add a unique index with no expression and no predicate, or refresh without CONCURRENTLY.",
  },
  {
    code: "OKM1823",
    title: "Security definer path",
    summary: "A SECURITY DEFINER function has no search_path.",
    fix: "Set search_path on the function to the schemas it is allowed to see.",
  },
  {
    code: "OKM1824",
    title: "Function dependencies",
    summary:
      "A plpgsql function has no dependsOn. Postgres does not record dependencies inside the body.",
    fix: "List dependsOn. LANGUAGE sql with BEGIN ATOMIC is inferred and does not need the list.",
  },
  {
    code: "OKM1825",
    title: "Missing privilege",
    summary: "A role lacks a privilege on a managed object.",
    fix: "Grant the privilege, or change the role. okm doctor reports the object and the privilege.",
  },
  {
    code: "OKM1826",
    title: "Namespace holds another ledger",
    summary:
      "A table's namespace option names a schema that already holds an okm_meta table. That ledger belongs to another catalog, and one database keeps one ledger per catalog. A second ledger in a schema this catalog writes to would record the same tables twice and its hash would never match.",
    fix: "Baseline this config over the old one: okm migrate baseline, then drop the old ledger tables (okm_meta, okm_history, okm_steps, okm_backfill) in that schema. Or point the table's namespace at a schema no other catalog owns.",
    since: "0.12",
  },
  {
    code: "OKM1827",
    title: "Table may not be okm's",
    summary:
      "okm push would move a table into the schema a namespace option names, and nothing shows that OKModel declared it where it is. The ledger predates the record of declared tables, and no migration snapshot has the ledger's head hash.",
    fix: "If the table is okm's, pass --allow-table-move to okm push. If it is not, rename it, or give the declared table another sqlName.",
    escapeHatches: [hatch("OKM1827", "--allow-table-move")],
    since: "0.12",
  },
  {
    code: "OKM1830",
    title: "Lock outside transaction",
    summary: "find was called with a row lock outside tx().",
    fix: "Take the lock inside tx(). Advisory locks are transaction-scoped too.",
  },
  {
    code: "OKM1840",
    title: "Replica not allowed",
    summary: "A replica route was used on an operation that requires the primary, or inside tx().",
    fix: "Use the primary. Writes, batch, locks, and tx() never go to a replica.",
  },
  {
    code: "OKM1841",
    title: "External object differs",
    summary: "An external object does not match the owner's exported catalog.",
    fix: "Update the dependency's export, or stop treating the object as external.",
  },
  {
    code: "OKM1842",
    title: "Cross-database foreign key",
    summary: "A foreign key points at a table in another database.",
    fix: "Keep the foreign key inside one database. Cross-catalog keys are allowed only there.",
  },
  {
    code: "OKM1843",
    title: "No eligible replica",
    summary:
      "A replica was required and none is eligible: unhealthy, behind the session, or none configured.",
    fix: "Configure a replica or drop the route. This call does not read the primary.",
  },
  {
    code: "OKM1844",
    title: "Fallback refused",
    summary: "An automatic read found no eligible replica and fallback is error.",
    fix: "Restore a replica, or set fallback to primary if the primary should absorb the read.",
  },
  {
    code: "OKM1845",
    title: "Target unresolved",
    summary: "The target could not be resolved. The tenant is unknown or the resolver failed.",
    fix: "Check the tenant id and the resolver. Connection details are not guessed.",
  },
  {
    code: "OKM1846",
    title: "Acquire timeout",
    summary: "The pool did not hand out a connection within timeouts.acquire.",
    fix: "Raise timeouts.acquire, or stop holding connections. The wait does not spill into another pool.",
  },
  {
    code: "OKM1847",
    title: "Blocking step",
    summary:
      "A step holds a lock that blocks readers and writers while it runs, or rewrites the table, and the table has more than 100,000 estimated rows.",
    fix: "Apply it in a maintenance window with --allow-blocking, or change the plan so the step is not needed.",
    escapeHatches: [hatch("OKM1847", "--allow-blocking")],
  },
  {
    code: "OKM1848",
    title: "Expression refused",
    summary: "Postgres refused a statement or expression in a scratch database.",
    fix: "Change the expression to what the message says Postgres needs, for example an immutable function.",
  },
  {
    code: "OKM1849",
    title: "Idle in transaction",
    summary:
      "A tx() callback made no database call for longer than timeouts.idleInTransaction, so the transaction was rolled back. The callback was waiting on something that is not the database.",
    fix: "Move awaits that are not database calls out of the tx() callback, or raise timeouts.idleInTransaction. This error is never retried.",
    since: "0.12",
  },
  {
    code: "OKM1850",
    title: "Protected target",
    summary:
      "The operation is blocked on a protected target, or a statement changes what PUBLIC holds.",
    fix: "Use a read-only command or an expand migration. Remove a grant to PUBLIC, or a revoke from PUBLIC on an object the migration does not make.",
    escapeHatches: [hatch("OKM1850", "--allow-protected")],
  },
  {
    code: "OKM1851",
    title: "Target not empty",
    summary: "Provisioning was asked to fill a target that already has objects.",
    fix: "A database with tables and no history keeps its data through okm pull, okm generate, and okm migrate baseline, as the Existing database guide shows. Otherwise provision an empty schema or an empty database. A non-empty target is refused.",
  },
  {
    code: "OKM1852",
    title: "Protection mismatch",
    summary:
      "Targets that resolve to the same database disagree about protection, or tenants of one schema-per-tenant database do.",
    fix: "Give those targets the same protection flag. okm check and okm doctor both report this.",
  },
  {
    code: "OKM1853",
    title: "Target not named",
    summary: "Several targets are configured and the command was not given --target.",
    fix: "Pass --target <name>. The command does not guess.",
  },
  {
    code: "OKM1854",
    title: "Pooler session",
    summary:
      "Two statements on the same connection saw different backend pids. A transaction-mode pooler is in the way.",
    fix: "Use a direct connection.",
    escapeHatches: [hatch("OKM1854", "--allow-pooler")],
  },
  {
    code: "OKM1855",
    title: "Pull would overwrite",
    summary: "okm pull or okm import drizzle found a file it would replace. It writes nothing.",
    fix: "Pass --out <directory> to write somewhere else, or move the file.",
  },
  {
    code: "OKM1856",
    title: "Drizzle is not installed",
    summary: "okm import drizzle could not resolve drizzle-orm from the project.",
    fix: "Install drizzle-orm in the project that owns the schema.",
  },
  {
    code: "OKM1857",
    title: "Already has history",
    summary: "okm migrate baseline was asked to write history on a target that already has it.",
    fix: "Baseline is for a database with no OKModel history. Use okm migrate status, or point at another target.",
  },
  {
    code: "OKM1858",
    title: "Baseline mismatch",
    summary: "The live database does not match the model snapshot that baseline would record.",
    fix: "Change the schema or the database until they match, then okm migrate baseline records the match.",
  },
  {
    code: "OKM1859",
    title: "Store fingerprint",
    summary: "A store fingerprint blocks this state-changing command when there is no terminal.",
    fix: "Open a terminal for this invocation. A terminal is friction, not proof of a human.",
  },
  {
    code: "OKM1860",
    title: "Feature refused",
    summary: "The configured dialect refuses a feature this schema uses.",
    fix: "Use the portable alternative named in the error. The message names the dialect, the feature, and the first version that would support it when one exists.",
  },
  {
    code: "OKM1862",
    title: "Different driver",
    summary: "A driver package is already installed and the driver flag names a different one.",
    fix: "Drop the driver flag, or remove the installed driver package before choosing another.",
  },
  {
    code: "OKM1863",
    title: "Init decision",
    summary: "okm init needs a choice and this invocation is not interactive.",
    fix: "Pass the flag named in the message. The flags are --driver, --tenancy, and --install.",
  },
  {
    code: "OKM1864",
    title: "User-modified file",
    summary: "A file init recorded was edited, so init leaves it unchanged.",
    fix: "Keep the file, or pass the force-file flag with that path to replace it.",
  },
  {
    code: "OKM1865",
    title: "Unsupported project",
    summary: "The directory has no package.json, cannot be written, or a path leaves it.",
    fix: "Use a package directory that can be written, and keep paths inside it.",
  },
  {
    code: "OKM1866",
    title: "Plan hash mismatch",
    summary: "The plan hash does not match this directory anymore.",
    fix: "Print the plan again and pass the new plan-hash.",
  },
  {
    code: "OKM1867",
    title: "Tenancy mode",
    summary: "Tenancy schema or database is not supported by init yet.",
    fix: "Pass --tenancy none, or --tenancy column.",
  },
  {
    code: "OKM1881",
    title: "Agent files drifted",
    summary:
      "okm agents status found an agent file that is not current: the AGENTS.md block, the CLAUDE.md import, or a skill file is stale, missing, or modified.",
    fix: "Use okm agents update to rewrite the block and any unmodified skill, or okm init --agents when the files were never written.",
    since: "0.10",
  },
  {
    code: "OKM1882",
    title: "Agent markers damaged",
    summary:
      "A file has a BEGIN OKMODEL or END OKMODEL line that is malformed, unpaired, or out of order, so okm cannot tell which text it owns. It does not repair markers.",
    fix: "Restore one BEGIN OKMODEL line and one END OKMODEL line, or delete both and the text between them, then repeat the command.",
    since: "0.10",
  },
  {
    code: "OKM1883",
    title: "Agent block duplicated",
    summary:
      "A file has more than one OKMODEL block, so okm cannot tell which one it owns. It does not merge blocks.",
    fix: "Keep one OKMODEL block and delete the others, then repeat the command.",
    since: "0.10",
  },
  {
    code: "OKM1884",
    title: "Agent files need a yes",
    summary:
      "The plan changes an existing file, and okm cannot ask: there is no terminal, or --json is on, and --yes was not passed.",
    fix: "Read the plan with the dry flag, then pass --yes. Or answer the prompt on a terminal.",
    since: "0.10",
  },
  {
    code: "OKM1885",
    title: "Agent content refused",
    summary:
      "The skill files in the installed package are missing, are not markdown, are a symlink, or contain a hidden character. okm copies agent files only from its own package, and only when they pass these checks.",
    fix: "Reinstall okmodel from the registry.",
    since: "0.10",
  },
  {
    code: "OKM1886",
    title: "Agent path refused",
    summary:
      "An agent file path is not on the list okm may write, resolves outside the project directory, is not a regular file, or could not be written.",
    fix: "Keep the agent files as regular files inside the project directory.",
    since: "0.10",
  },
  {
    code: "OKM1887",
    title: "Agent file changed",
    summary:
      "A file changed after the plan was made and before it was replaced, so okm stopped. Files already written stay.",
    fix: "Repeat the command so the diff matches the file.",
    since: "0.10",
  },
  {
    code: "OKM1888",
    title: "Init record damaged",
    summary:
      ".okm/init.json is not a JSON object, so okm cannot record the hashes of the agent files it writes.",
    fix: "Restore .okm/init.json from version control, or delete it and use okm init again.",
    since: "0.10",
  },
  {
    code: "OKM1890",
    title: "Observer keys",
    summary: "writeObserver keys named a table that has no primary key or is not in the schema.",
    fix: "Add a primary key on that table, or remove it from writeObserver({ keys }).",
  },
  ...WARNING_RULES.map(warningDoc),
  {
    code: "OKM2121",
    title: "Sequence bounds",
    summary:
      "A sequence or counter has min above max, a start outside that range, or a start outside the column type.",
    fix: "Set min below max, and keep start inside that range and inside the column type.",
    since: "0.10",
  },
  {
    code: "OKM2122",
    title: "Sequence still used",
    summary:
      "A column still defaults to a sequence that is not in the catalog, or a counter's scope, reset, or type would change in place.",
    fix: "Keep the sequence, or change the column before dropping it. Add a new series instead of editing a counter key.",
    since: "0.10",
  },
  {
    code: "OKM2124",
    title: "Sequence type change",
    summary:
      "PostgreSQL cannot change a sequence type in place. A smaller type is refused, and so is any other in-place change of as.",
    fix: "Keep the current type. A wider type needs a new sequence.",
    since: "0.10",
  },
  {
    code: "OKM1891",
    title: "Ambiguous config",
    summary: "Two okmodel.config.ts files are the same distance from the working directory.",
    fix: "Pass --config <path> to the config this command should load.",
  },
  {
    code: "OKM1892",
    title: "Workspace choice",
    summary: "okm init needs a workspace and this invocation is not interactive.",
    fix: "Pass --workspace <name>, --all-workspaces, or --shared.",
  },
  {
    code: "OKM1893",
    title: "Shared migrations",
    summary: "Two packages use the same migrations directory.",
    fix: "Give each package its own migrations directory.",
  },
  {
    code: "OKM1894",
    title: "Testing object exists",
    summary:
      "testing() found a table, type, or extension that already exists in the database. Two testing() calls on one database hit the same code.",
    fix: "Use an empty database, or pass migrate: false when the schema is already applied.",
    since: "0.10",
  },
  {
    code: "OKM1895",
    title: "Usage",
    summary: "The command line was not accepted.",
    fix: "`okm --help` lists the commands, and `okm <command> --help` lists that command's flags.",
    since: "0.10",
  },
  {
    code: "OKM1896",
    title: "Reprint needs a writable session",
    summary:
      "A check, picklist, domain check, generated column, or btree index expression is reprinted on a temporary table. This connection is read-only, or the role cannot create temporary tables.",
    fix: "Point the command at a writable primary. The role needs TEMP on the database. It does not need CREATE on the schema. Parallel runs use a random temporary name.",
    since: "0.10",
  },
  {
    code: "OKM1897",
    title: "Pull left objects behind",
    summary:
      "okm push would drop a column or constraint that okm pull listed under not pulled yet.",
    fix: "Those columns and constraints stay in the database. Pull did not write them, so push does not drop them.",
    since: "0.10",
  },
  {
    code: "OKM1898",
    title: "Data loss",
    summary: "okm push would drop columns and tables that hold rows.",
    fix: "Keep the column or table, or pass --allow-data-loss when those rows can go.",
    since: "0.10",
  },
  {
    code: "OKM1910",
    title: "Roles config",
    summary:
      "roles is missing, still uses a name string, names an unknown role, or a grant says all.",
    fix: "Use roles: { migration: { name, env }, app: { name, env } }. okm roles apply --admin-env NAME creates the missing roles. For a SQL name in memberOf, write the roles key. On PostgreSQL 15, inherit: false must be on every membership of the role.",
    since: "0.10",
  },
  {
    code: "OKM1911",
    title: "Role missing",
    summary: "A role named by the config does not exist yet.",
    fix: "okm roles apply --admin-env NAME creates the missing roles.",
    since: "0.10",
  },
  {
    code: "OKM1912",
    title: "Password refused",
    summary:
      "The password command refused a weak password, an unencoded URL character, a secret file, or a server that will not take a client SCRAM verifier.",
    fix: "Pass --allow-weak-password or --generate --env-file, percent-encode the password, or pass --plain when the server asks for plaintext.",
    since: "0.10",
  },
  {
    code: "OKM1913",
    title: "Revoke missed",
    summary:
      "A REVOKE left the privilege in place because another role granted it. PostgreSQL treats that revoke as a no-op.",
    fix: "Connect as that grantor, or GRANT the migration role ADMIN OPTION and revoke with GRANTED BY.",
    since: "0.10",
  },
  {
    code: "OKM1915",
    title: "Composite change refused",
    summary:
      "A composite field type change is used by an array, a nested composite, or a function, or a new non-null field has no fill, or a column swap was not confirmed.",
    fix: "Add a fill for the new field, confirm the column swap, or write the copy by hand. Nothing was changed.",
    since: "0.10",
  },
  {
    code: "OKM1914",
    title: "Role attribute",
    summary:
      "A managed role is a superuser, has CREATEROLE, has BYPASSRLS without a reason, or owns a table, or okm roles apply cannot do what was asked: membership options PostgreSQL 15 cannot express, or a role this login may not create or alter. From PostgreSQL 16, a CREATEROLE role that is not a superuser cannot alter a role it did not create.",
    fix: "Follow the fix in the message. A refusal changes nothing. On PostgreSQL 15, inherit: false must be on every membership of the role, and the role can hold no membership the config leaves out.",
    since: "0.10",
  },
  {
    code: "OKM1920",
    title: "Generated column",
    summary:
      "A generated column is virtual where PostgreSQL refuses it, names another generated column, or a base column it uses would be dropped.",
    fix: "Use STORED, drop the dependent first, or change the expression.",
    since: "0.10",
  },
  {
    code: "OKM1921",
    title: "Foreign key target",
    summary:
      "The referenced columns are not a primary key, a unique constraint, or a non-partial unique index.",
    fix: "Add that key on the target, or point the foreign key at the columns that already have one.",
    since: "0.10",
  },
  {
    code: "OKM1922",
    title: "Generated values",
    summary:
      "Existing rows would violate a check or NOT NULL on a virtual generated column. Nothing was changed.",
    fix: "Change the expression or the rows, then plan again.",
    since: "0.10",
  },
  {
    code: "OKM1899",
    title: "Ledger name taken",
    summary: "A migration ledger name already belongs to another table.",
    fix: "Rename that table, or drop it. okm keeps its migration ledger under this name.",
    since: "0.10",
  },
  {
    code: "OKM1900",
    title: "View cycle",
    summary: "Two views list each other in tables, so neither can be created first.",
    fix: "Remove one view from the other's tables.",
    since: "0.10",
  },
  {
    code: "OKM1901",
    title: "Null view column",
    summary:
      "A view column declared not null came back NULL. PostgreSQL does not store view nullability, so the declaration is checked when the row is read.",
    fix: "Declare the column with .nullable(), or stop the query from returning NULL.",
    since: "0.10",
  },
  {
    code: "OKM1902",
    title: "Invoker privilege",
    summary:
      "A security-invoker view reads a base table this role cannot select. The view fails at read time for this role.",
    fix: "Grant SELECT on the base table, or declare the view with security: { definer: reason }.",
    since: "0.10",
  },
  {
    code: "OKM1903",
    title: "Index shape",
    summary:
      "An index uses an option its access method does not support. Unique, descending, and nulls order are btree. Include is btree, gist, or spgist, and only plain columns.",
    fix: "Change the method, or remove the option the message names.",
    since: "0.10",
  },
  {
    code: "OKM2200",
    title: "Observer buffer overflow",
    summary:
      "The write-observer buffer dropped the oldest unit because it exceeded the pending-event ceiling.",
    fix: "Drain handlers with flush() more often, or raise maxPending on writeObserver. The write path does not wait.",
  },
  {
    code: "OKM2201",
    title: "Production timeouts",
    summary:
      "okm doctor --production found a lock_timeout or statement_timeout of 0. Apply or a statement can then wait without limit. The finding is a warning: nothing is refused.",
    fix: "Set timeouts.lock in the config, and ALTER ROLE <app role> SET statement_timeout to the limit you want.",
    since: "0.10",
  },
  {
    code: "OKM2202",
    title: "Target not protected",
    summary:
      "okm doctor --production selected a target that does not set protected: true in the config. A name such as production and NODE_ENV are never read. A fingerprint in this machine's store does not count: it protects one machine.",
    fix: "Set protected: true on the production target in okmodel.config.ts.",
    since: "0.10",
  },
  {
    code: "OKM2203",
    title: "Pooler target",
    summary:
      "okm doctor --production found a target URL that okm migrate apply refuses as a pooler: a host with pooler or pgbouncer in it, port 6543 or 6432, or ?pgbouncer=true. It is a warning, and a failure when the command line or the config lets apply through.",
    fix: "Point the target at a direct connection, and remove the setting that allows a pooler.",
    since: "0.10",
  },
  {
    code: "OKM2204",
    title: "Production check failed",
    summary:
      "okm doctor --production found at least one fail finding. The report lists each finding with its id and a one-line fix.",
    fix: "Fix each fail finding, then check the target again with okm doctor --production.",
    since: "0.10",
  },
  {
    code: "OKM2205",
    title: "Sequence behind its rows",
    summary:
      "okm doctor found a sequence whose last value is behind the highest stored id. The finding prints the exact setval. Nothing is written.",
    fix: "Apply the printed setval. The next value then follows the highest stored id.",
    since: "0.10",
  },
  {
    code: "OKM2206",
    title: "Sequence range half used",
    summary:
      "okm doctor found a sequence that has used at least half of the range between its minimum and maximum.",
    fix: "Widen the sequence type or its maximum before the range ends.",
    since: "0.10",
  },
  {
    code: "OKM2208",
    title: "HNSW shared memory",
    summary:
      "An hnsw index build failed with SQLSTATE 53100. The build needs more shared memory than the session has. Nothing else in the plan was changed by this hint.",
    fix: "Raise maintenance_work_mem for the build, or lower the index m. A table that already has rows needs the memory before the index is created.",
  },
  {
    code: "OKM2207",
    title: "Counter behind its rows",
    summary:
      "okm doctor found a counter row behind the highest number stored for that scope and period. A value written by hand can leave it there.",
    fix: "Let the trigger assign the next number, or stop writing the number by hand.",
    since: "0.10",
  },
  {
    code: "OKM2131",
    title: "Scoped write in another batch",
    summary:
      "A batch holds a write from a scoped client, and the batch is not on that scope. The tenant is set on the scoped client's connection, so row-level security would refuse the write. Nothing was sent.",
    fix: "Put each scope's writes in scope.batch([...]), for example db.for({ tenantId }).batch([...]).",
    since: "0.11",
  },
  {
    code: "OKM2209",
    title: "Event trigger privilege",
    summary:
      "Creating an event trigger needs a superuser, or a host role that can create one. A plain role gets 42501. Neon grants this to neon_superuser. Supabase grants it to postgres. Another host has to say which role can create one.",
    fix: "Connect as that role for okm check and okm migrate apply, or ask the provider which role can create an event trigger.",
    since: "0.11",
  },
  {
    code: "OKM2210",
    title: "Partition manager overlap",
    summary:
      "partman.part_config lists a table that also has an OKM partition rule. pg_partman stops pre-making partitions after a partition OKM created. okm check fails.",
    fix: 'Remove the partman row, or set children: "external" and let pg_partman own the children.',
  },
  {
    code: "OKM2211",
    title: "Fleet contract",
    summary:
      "A migration has a contract step, and at least one database does not have the previous expand migration. An unreachable database counts as missing. Nothing was applied.",
    fix: "Apply the expand migration to every target first, including ones this attempt could not reach. Each protected target still stops on its own.",
    escapeHatches: [hatch("OKM2211", "--allow-contract-gap")],
    since: "0.11",
  },
  {
    code: "OKM2212",
    title: "Notification queue",
    summary:
      "pg_notification_queue_usage() is at least one half. A full queue drops NOTIFY. watch keeps reading on its timer, and the warning is the queue.",
    fix: "Slow the writers, set watch({ notify: false }) on a hot table, or raise throttle so commits are not waiting on the notification queue.",
    since: "0.11",
  },
  {
    code: "OKM2300",
    title: "Weak override reason",
    summary:
      "A migration override gives a reason that is shorter than 12 characters, only stop-list words, or only the code repeated. This is a warning: nothing is refused.",
    fix: "Write one sentence that says why this step is safe here: what was checked, and who agreed.",
    since: "0.10",
  },
  // Reserved, not registered (no raising path): version OKM1807–OKM1809,
  // extension OKM1815–OKM1819, adapter capability refusal OKM1880 and OKM1889. OKM1881–OKM1888 (agent files) and
  // OKM1890–OKM1903 are registered.
  // OKM1140–OKM1179 stay reserved (D291).
];

/**
 * Copies one warning rule into a doctor entry.
 *
 * @param rule - Catalog rule
 * @returns The registry entry
 */
function warningDoc(rule: WarningRule): ErrorDoc {
  return {
    code: rule.code,
    title: rule.title,
    summary: rule.summary,
    fix: rule.fix,
    safeAlternatives: rule.safeAlternatives,
    escapeHatches: rule.escapeHatches,
    rule: rule.rule,
    defaultLevel: rule.defaultLevel,
    severity: rule.severity,
    phase: rule.phase,
    evidence: rule.evidence,
    since: "0.10",
  };
}

let byCode: ReadonlyMap<string, ErrorDoc> | undefined;

/**
 * Looks up one code.
 *
 * The map is built on the first call, not at import.
 *
 * @param code - Spec code, for example `OKM1401`
 * @returns The doctor entry, or `undefined` when the code is not in spec §21
 */
export function errorDoc(code: string): ErrorDoc | undefined {
  const index = byCode ?? indexDocs();
  return index.get(code);
}

function indexDocs(): ReadonlyMap<string, ErrorDoc> {
  const index = new Map<string, ErrorDoc>();
  for (const doc of ERROR_DOCS) index.set(doc.code, doc);
  byCode = index;
  return index;
}
