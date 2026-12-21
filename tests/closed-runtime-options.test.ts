/**
 * Every option object of the write path and the runtime features refuses a key or a value it does
 * not take, with OKM1120, one sentence, and a fix that helps (decision:every-option-object-refuses-what-it-does-not-take).
 *
 * Each row is `[label, call, code, part of the message, part of the fix]`. The calls that need a
 * client run on PGlite, which is Postgres, so the refusal comes from the same planner a server
 * client uses. A refusal comes before any statement is sent. The rows that need a server round trip
 * are in `closed-runtime-pg.test.ts`.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { manyThrough, schema, t, table, sql } from "../src/dialects/pg/index.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import { withClient } from "../packages/harness/src/client-matrix.js";
import { queryObserver, toOtel, writeObserver } from "../src/runtime/observe.js";
import { otel } from "../src/runtime/otel.js";
import { okid } from "../src/runtime/ids/okid-generator.js";
import { listen } from "../src/runtime/pg/listen.js";
import { named } from "../src/runtime/pg/named.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { topology } from "../src/runtime/pg/topology.js";
import { watch } from "../src/runtime/pg/watch.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { archivable } from "../src/runtime/traits/index.js";
import { warnings } from "../src/runtime/warnings/index.js";
import { assertProjectWarnings } from "../src/runtime/warnings/config.js";

const any = (value: unknown): never => value as never;
const BAD: Record<string, unknown> = { zzz: 1 };
const URL_ = "postgres://okm:okm@127.0.0.1:1/okm";

const notes = table(
  "notes",
  {
    id: t.integer().primaryKey(),
    title: t.text(),
    n: t.integer().nullable(),
  },
  { relations: { tags: manyThrough("tags", "noteTags") } },
);
const tags = table("tags", { id: t.integer().primaryKey(), name: t.text() });
const noteTags = table(
  "noteTags",
  { noteId: t.integer().references("notes"), tagId: t.integer().references("tags") },
  { primaryKey: ["noteId", "tagId"] },
);
const tasks = table(
  "tasks",
  { id: t.integer().primaryKey(), title: t.text() },
  { traits: [archivable()] },
);
const orders = table(
  "orders",
  { id: t.integer().primaryKey(), status: t.text() },
  { watch: watch() },
);
const PROCEDURE = fn("bump", {
  kind: "procedure",
  arguments: [{ name: "amount", type: t.integer() }],
  language: "sql",
  body: sql`select 1`,
});
const app = schema({ tables: [notes, tags, noteTags, tasks, orders], functions: [PROCEDURE] });

type Db = {
  readonly notes: {
    insert(row: object, options?: object): PromiseLike<unknown> & { expect(n: unknown): unknown };
    update(input: unknown, options?: object): PromiseLike<unknown>;
    delete(
      input: unknown,
      options?: object,
    ): PromiseLike<unknown> & { all(reason: unknown): unknown };
    sync(...args: unknown[]): PromiseLike<unknown>;
  };
  readonly tasks: {
    archive(input: unknown, options?: object): PromiseLike<unknown>;
    restore(input: unknown, options?: object): PromiseLike<unknown>;
  };
  readonly orders: {
    until(...args: unknown[]): PromiseLike<unknown>;
    watch(...args: unknown[]): { run(): Promise<void>; stop(): Promise<void> };
  };
  tx(...args: unknown[]): Promise<unknown>;
  batch(ops: unknown, options?: unknown): PromiseLike<unknown>;
};

type Case = readonly [
  label: string,
  call: (db: Db) => unknown,
  code: string,
  message: string,
  fix: string,
];

const row = (id: number) => ({ id, title: "x" });

/** Refusals of the write path and the client calls. They run on a connected PGlite client. */
const CLIENT: readonly Case[] = [
  [
    "insert: an unknown option",
    (db) => db.notes.insert(row(1), BAD),
    "OKM1120",
    "insert() does not accept the option `zzz`.",
    "Accepted options: allow, onConflict, returning, signal, timeout, validate.",
  ],
  [
    "insert: a misspelt option names the close one",
    (db) => db.notes.insert(row(1), any({ retruning: true })),
    "OKM1120",
    "insert() does not accept the option `retruning`.",
    "Did you mean `returning`?",
  ],
  [
    "insert: the option expect",
    (db) => db.notes.insert(row(1), any({ expect: 1 })),
    "OKM1120",
    "insert() does not accept the option `expect`.",
    "Call .expect(n) on the handle.",
  ],
  [
    "insert: validate takes true or false",
    (db) => db.notes.insert(row(1), any({ validate: "no" })),
    "OKM1120",
    'insert() does not accept `"no"` for the option `validate`.',
    "Pass true or false.",
  ],
  [
    "insert: signal takes an AbortSignal",
    (db) => db.notes.insert(row(1), any({ signal: "x" })),
    "OKM1120",
    'insert() does not accept `"x"` for the option `signal`.',
    "Pass an AbortSignal",
  ],
  [
    "insert: timeout takes a duration",
    (db) => db.notes.insert(row(1), any({ timeout: "soon" })),
    "OKM1120",
    "insert() `timeout` must be a duration",
    'Pass timeout: "30s"',
  ],
  [
    "insert: returning takes true, false, or a list",
    (db) => db.notes.insert(row(1), any({ returning: "id" })),
    "OKM1120",
    "returning must be true, false, or a list of field names.",
    "Pass true, false, or a list of field names.",
  ],
  [
    "insert: allow takes a list",
    (db) => db.notes.insert(row(1), any({ allow: "id" })),
    "OKM1120",
    "allow must be a list of field names.",
    'Pass allow: ["fieldName"]',
  ],
  [
    "insert: allow names a field of the table",
    (db) => db.notes.insert(row(1), any({ allow: ["nope"] })),
    "OKM1120",
    "allow must name fields on the table.",
    "Name fields of notes: id, title, n.",
  ],
  [
    "insert: onConflict takes a shape",
    (db) => db.notes.insert(row(1), any({ onConflict: "zzz" })),
    "OKM1120",
    'onConflict must be "error", "ignore", { on, update }, or { on, return: true }.',
    'Pass onConflict: "ignore"',
  ],
  [
    "insert: an unknown key in onConflict update",
    (db) => db.notes.insert(row(1), any({ onConflict: { on: ["id"], update: ["title"], zzz: 1 } })),
    "OKM1120",
    "onConflict does not accept the option `zzz`.",
    "Accepted options: on, update.",
  ],
  [
    "insert: an unknown key in onConflict return",
    (db) => db.notes.insert(row(1), any({ onConflict: { on: ["id"], return: true, zzz: 1 } })),
    "OKM1120",
    "onConflict does not accept the option `zzz`.",
    "Accepted options: on, return.",
  ],
  [
    "insert: onConflict return takes true",
    (db) => db.notes.insert(row(1), any({ onConflict: { on: ["id"], return: false } })),
    "OKM1120",
    "onConflict does not accept `false` for the option `return`.",
    "Pass return: true, or leave it out.",
  ],
  [
    "insert: onConflict takes update or return",
    (db) =>
      db.notes.insert(row(1), any({ onConflict: { on: ["id"], update: ["title"], return: true } })),
    "OKM1120",
    "onConflict takes update or return, not both.",
    "Pass update to change the existing row",
  ],
  [
    "insert: onConflict update names a column",
    (db) => db.notes.insert(row(1), any({ onConflict: { on: ["id"], update: [] } })),
    "OKM1120",
    "onConflict update must name at least one column.",
    'Pass update: ["name"]',
  ],
  [
    "update: an unknown option",
    (db) => db.notes.update({ where: { id: 1 }, set: { title: "b" } }, BAD),
    "OKM1120",
    "update() does not accept the option `zzz`.",
    "Accepted options: allow, returning, signal, timeout, validate.",
  ],
  [
    "update: an unknown key in the target",
    (db) => db.notes.update(any({ where: { id: 1 }, set: { title: "b" }, zzz: 1 })),
    "OKM1120",
    "update() does not accept the option `zzz`.",
    "Accepted options: set, where, limit, wait, version.",
  ],
  [
    "update: an option in the target says where it goes",
    (db) => db.notes.update(any({ where: { id: 1 }, set: { title: "b" }, timeout: 5 })),
    "OKM1120",
    "update() does not accept the option `timeout`.",
    "signal, timeout, and validate go in the second argument.",
  ],
  [
    "update: an unknown key in a row of a list",
    (db) => db.notes.update(any([{ id: 1, set: { title: "b" }, zzz: 1 }])),
    "OKM1120",
    "update() does not accept the option `zzz`.",
    "Accepted options: id, set, where, version.",
  ],
  [
    "update: an empty set",
    (db) => db.notes.update({ where: { id: 1 }, set: {} }),
    "OKM1120",
    "update set is empty.",
    "Put at least one field in set",
  ],
  [
    "update: wait takes Wait.skip",
    (db) => db.notes.update(any({ where: { id: 1 }, set: { title: "b" }, limit: 1, wait: "skip" })),
    "OKM1120",
    'update() does not accept `"skip"` for the option `wait`.',
    "Pass wait: Wait.skip",
  ],
  [
    "delete: an unknown option",
    (db) => db.notes.delete({ where: { id: 77 } }, BAD),
    "OKM1120",
    "delete() does not accept the option `zzz`.",
    "Accepted options: returning, signal, timeout.",
  ],
  [
    "delete: an unknown key in the target",
    (db) => db.notes.delete(any({ where: { id: 77 }, zzz: 1 })),
    "OKM1120",
    "delete() does not accept the option `zzz`.",
    "Accepted options: where, limit.",
  ],
  [
    "expect: a count is a whole number from 0 up",
    (db) => db.notes.insert(row(1)).expect(-1),
    "OKM1120",
    "expect() does not accept `-1` for the count.",
    "Pass a whole number from 0 up",
  ],
  [
    "expect: a string is not a count",
    (db) => db.notes.insert(row(1)).expect("x"),
    "OKM1120",
    'expect() does not accept `"x"` for the count.',
    "such as .expect(1)",
  ],
  [
    "archive: an unknown option",
    (db) => db.tasks.archive({ where: { id: 1 } }, BAD),
    "OKM1120",
    "archive() does not accept the option `zzz`.",
    "Accepted options: signal, timeout.",
  ],
  [
    "archive: the option expect",
    (db) => db.tasks.archive({ where: { id: 1 } }, any({ expect: 1 })),
    "OKM1120",
    "archive() does not accept the option `expect`.",
    "Call .expect(n) on the handle.",
  ],
  [
    "archive: an option that does nothing here",
    (db) => db.tasks.archive({ where: { id: 1 } }, any({ returning: true })),
    "OKM1120",
    "archive() does not accept the option `returning`.",
    "Accepted options: signal, timeout.",
  ],
  [
    "archive: an unknown key in the target",
    (db) => db.tasks.archive(any({ where: { id: 1 }, zzz: 1 })),
    "OKM1120",
    "archive() does not accept the option `zzz`.",
    "Accepted options: where.",
  ],
  [
    "restore: an unknown option",
    (db) => db.tasks.restore({ where: { id: 1 } }, BAD),
    "OKM1120",
    "restore() does not accept the option `zzz`.",
    "Accepted options: signal, timeout.",
  ],
  [
    "restore: an unknown key beside archiveId",
    (db) => db.tasks.restore(any({ archiveId: "x", zzz: 1 })),
    "OKM1120",
    "restore() does not accept the option `zzz`.",
    "Accepted options: where, archiveId.",
  ],
  [
    "restore: where and archiveId together",
    (db) => db.tasks.restore(any({ where: { id: 1 }, archiveId: "x" })),
    "OKM1120",
    "restore takes where or archiveId, not both.",
    "Pass restore({ where })",
  ],
  [
    "sync: an unknown option",
    (db) => db.notes.sync(1, "tags", [1], BAD),
    "OKM1120",
    "sync() does not accept the option `zzz`.",
    "Accepted options: signal, timeout, route.",
  ],
  [
    "sync: the option expect",
    (db) => db.notes.sync(1, "tags", [1], { expect: 1 }),
    "OKM1120",
    "sync() does not accept the option `expect`.",
    "Call .expect(n) on the handle.",
  ],
  [
    "sync: route takes primary or replica",
    (db) => db.notes.sync(1, "tags", [1], { route: "somewhere" }),
    "OKM1120",
    'sync() does not accept `"somewhere"` for the option `route`.',
    'Pass "primary" or "replica".',
  ],
  [
    "sync: ids are a list",
    (db) => db.notes.sync(1, "tags", 1),
    "OKM1120",
    "sync ids must be a list.",
    "Pass the ids as an array",
  ],
  [
    "tx: an unknown option",
    (db) => db.tx(BAD, async () => 1),
    "OKM1120",
    "tx() does not accept the option `zzz`.",
    "Accepted options: isolation, onLostCommit, retry, signal, timeout.",
  ],
  [
    "tx: isolation names its values",
    (db) => db.tx({ isolation: "zzz" }, async () => 1),
    "OKM1120",
    'tx() does not accept `"zzz"` for the option `isolation`.',
    "Pass one of: read committed, repeatable read, serializable.",
  ],
  [
    "tx: signal takes an AbortSignal",
    (db) => db.tx({ signal: "x" }, async () => 1),
    "OKM1120",
    'tx() does not accept `"x"` for the option `signal`.',
    "Pass an AbortSignal",
  ],
  [
    "tx: timeout takes a duration above 0",
    (db) => db.tx({ timeout: 0 }, async () => 1),
    "OKM1120",
    "tx() timeout must be a duration above 0.",
    'Pass timeout: "30s"',
  ],
  [
    "tx: retry is a whole number",
    (db) => db.tx({ retry: "x" }, async () => 1),
    "OKM1121",
    "retry must be an integer from 0 up.",
    "Pass retry: 3",
  ],
  [
    "tx: options go first",
    (db) => db.tx(async () => 1, { retry: 1 }),
    "OKM1120",
    "options go first: tx(options, fn).",
    "Write tx({ isolation",
  ],
  [
    "tx: an unknown option on a nested call",
    (db) => db.tx((outer: Db) => outer.tx(BAD, async () => 1)),
    "OKM1120",
    "tx() does not accept the option `zzz`.",
    "Accepted options: isolation",
  ],
  [
    "batch: an unknown option",
    (db) => db.batch([db.notes.insert(row(2))], BAD),
    "OKM1120",
    "batch() does not accept the option `zzz`.",
    "Accepted options: signal, timeout.",
  ],
  [
    "batch: timeout takes a duration",
    (db) => db.batch([db.notes.insert(row(2))], { timeout: "soon" }),
    "OKM1120",
    "batch() `timeout` must be a duration",
    'Pass timeout: "30s"',
  ],
  [
    "batch: signal takes an AbortSignal",
    (db) => db.batch([db.notes.insert(row(2))], { signal: "x" }),
    "OKM1120",
    'batch() does not accept `"x"` for the option `signal`.',
    "Pass an AbortSignal",
  ],
  [
    "advisoryLock: an unknown option",
    (db) => db.tx((inside: any) => inside.advisoryLock(1, BAD)),
    "OKM1120",
    "advisoryLock() does not accept the option `zzz`.",
    "Accepted options: signal, timeout, route, wait.",
  ],
  [
    "advisoryLock: timeout takes a duration",
    (db) => db.tx((inside: any) => inside.advisoryLock(1, { timeout: "soon" })),
    "OKM1120",
    "advisoryLock() `timeout` must be a duration",
    'Pass timeout: "30s"',
  ],
  [
    "advisoryLock: route takes primary or replica",
    (db) => db.tx((inside: any) => inside.advisoryLock(1, { route: "x" })),
    "OKM1120",
    'advisoryLock() does not accept `"x"` for the option `route`.',
    'Pass "primary" or "replica".',
  ],
  [
    "advisoryLock: wait takes a Wait member, never a string",
    (db) => db.tx((inside: any) => inside.advisoryLock(1, { wait: "skip" })),
    "OKM1120",
    'advisoryLock() does not accept `"skip"` for the option `wait`.',
    'Pass Wait.nowait or Wait.skip from "okmodel/pg/lock".',
  ],
  [
    "notify: a second argument is refused, not dropped",
    (db) => db.tx((inside: any) => inside.notify("jobs", "payload")),
    "OKM1120",
    'notify() does not accept `"payload"` for its second argument.',
    "Call notify(channel) with the channel only.",
  ],
  [
    "until: an unknown option",
    (db) => db.orders.until({ query: { where: { id: 1 } }, ...BAD }),
    "OKM1120",
    "until() does not accept the option `zzz`.",
    "Accepted options: query, timeout, signal.",
  ],
  [
    "until: signal takes an AbortSignal",
    (db) => db.orders.until({ query: { where: { id: 1 } }, timeout: "1s", signal: "x" }),
    "OKM1120",
    'until() does not accept `"x"` for the option `signal`.',
    "Pass an AbortSignal.",
  ],
  [
    "watch: an unknown option",
    (db) => db.orders.watch({ ...BAD }, () => undefined).run(),
    "OKM1120",
    "watch() does not accept the option `zzz`.",
    "Accepted options: maxLag, throttle, signal, onError, requirePush, query.",
  ],
  [
    "watch: requirePush takes true",
    (db) => db.orders.watch({ requirePush: "yes" }, () => undefined).run(),
    "OKM1120",
    'watch() does not accept `"yes"` for the option `requirePush`.',
    "Pass requirePush: true",
  ],
  [
    "watch: signal takes an AbortSignal",
    (db) => db.orders.watch({ signal: "x" }, () => undefined).run(),
    "OKM1120",
    'watch() does not accept `"x"` for the option `signal`.',
    "Pass an AbortSignal.",
  ],
  [
    "watch: onError takes a function",
    (db) => db.orders.watch({ onError: "x" }, () => undefined).run(),
    "OKM1120",
    'watch() does not accept `"x"` for the option `onError`.',
    "Pass a function",
  ],
  [
    "watch: maxLag has a floor",
    (db) => db.orders.watch({ maxLag: 0 }, () => undefined).run(),
    "OKM1120",
    "watch maxLag must be at least 1s and cannot be disabled.",
    'Pass maxLag: "30s"',
  ],
  [
    "listen: an unknown option",
    (db) => (listen as any)(db, "jobs", { ...BAD }, () => undefined).run(),
    "OKM1120",
    "listen() does not accept the option `zzz`.",
    "Accepted options: maxLag, throttle, signal, onError, requirePush.",
  ],
];

/** Refusals of the builders and handlers an app writes at startup. No client is needed. */
const BUILDERS: readonly Case[] = [
  [
    "writeObserver: an unknown option",
    () => writeObserver(BAD),
    "OKM1120",
    "writeObserver() does not accept the option `zzz`.",
    "Accepted options: keys, onCommit, onRollback, onUnknown, onObserverError, onEvent, maxPending, tag.",
  ],
  [
    "writeObserver: a misspelt option names the close one",
    () => writeObserver(any({ committed: () => undefined })),
    "OKM1120",
    "writeObserver() does not accept the option `committed`. Did you mean `onCommit`?",
    "Use `onCommit`.",
  ],
  [
    "writeObserver: a handler is a function",
    () => writeObserver(any({ onCommit: "x" })),
    "OKM1120",
    'writeObserver() does not accept `"x"` for the option `onCommit`.',
    "Pass a function for onCommit.",
  ],
  [
    "writeObserver: keys is a list of table names",
    () => writeObserver(any({ keys: "orders" })),
    "OKM1120",
    'writeObserver() does not accept `"orders"` for the option `keys`.',
    'keys: ["orders"]',
  ],
  [
    "writeObserver: maxPending is a whole number from 1",
    () => writeObserver(any({ maxPending: "x" })),
    "OKM1120",
    'writeObserver() does not accept `"x"` for the option `maxPending`.',
    "a whole number from 1 up",
  ],
  [
    "writeObserver: tag has a grammar",
    () => writeObserver({ tag: "!!" }),
    "OKM1120",
    'writeObserver() does not accept `"!!"` for the option `tag`.',
    "such as api.request",
  ],
  [
    "queryObserver: an unknown option",
    () => queryObserver(any({ query: () => undefined, ...BAD })),
    "OKM1120",
    "queryObserver() does not accept the option `zzz`.",
    "Accepted options: query, params, stack, tag, onObserverError, maxPending.",
  ],
  [
    "queryObserver: query is required",
    () => queryObserver(any({})),
    "OKM1120",
    "queryObserver() does not accept `undefined` for the option `query`.",
    "queryObserver({ query: (event) => log(event) })",
  ],
  [
    "queryObserver: params takes true or false",
    () => queryObserver(any({ query: () => undefined, params: "yes" })),
    "OKM1120",
    'queryObserver() does not accept `"yes"` for the option `params`.',
    "Pass true or false.",
  ],
  [
    "queryObserver: stack takes true or false",
    () => queryObserver(any({ query: () => undefined, stack: 1 })),
    "OKM1120",
    "queryObserver() does not accept `1` for the option `stack`.",
    "Pass true or false.",
  ],
  [
    "queryObserver: tag has a grammar",
    () => queryObserver({ query: () => undefined, tag: "no spaces" }),
    "OKM1120",
    'queryObserver() does not accept `"no spaces"` for the option `tag`.',
    "such as api.request",
  ],
  [
    "otel: an unknown option",
    () => otel(any({ tracer: { startSpan: () => undefined }, ...BAD })),
    "OKM1120",
    "otel() does not accept the option `zzz`.",
    "Accepted options: tracer, statement.",
  ],
  [
    "otel: a tracer is required",
    () => otel(any({})),
    "OKM1120",
    "otel() does not accept `undefined` for the option `tracer`.",
    "trace.getTracer",
  ],
  [
    "otel: statement takes true or false",
    () => otel(any({ tracer: { startSpan: () => undefined }, statement: "yes" })),
    "OKM1120",
    'otel() does not accept `"yes"` for the option `statement`.',
    "Pass true or false.",
  ],
  [
    "toOtel: an unknown option",
    () => toOtel(any({ op: "find", fingerprint: "f", summary: "s", text: "t" }), BAD),
    "OKM1120",
    "toOtel() does not accept the option `zzz`.",
    "Accepted options: statement.",
  ],
  [
    "toOtel: statement takes true or false",
    () =>
      toOtel(any({ op: "find", fingerprint: "f", summary: "s", text: "t" }), any({ statement: 1 })),
    "OKM1120",
    "toOtel() does not accept `1` for the option `statement`.",
    "Pass true or false.",
  ],
  [
    "warnings: an unknown option",
    () => warnings(BAD),
    "OKM1120",
    "warnings() does not accept the option `zzz`.",
    "Accepted options: levels, ignore, onWarning, env.",
  ],
  [
    "warnings: a level names its values",
    () => warnings(any({ levels: { "unordered-limit": "loud" } })),
    "OKM1120",
    'warnings() does not accept `"loud"` for the level of `unordered-limit`.',
    "Pass off, hint, warn, or error.",
  ],
  [
    "warnings: env names its values",
    () => warnings(any({ env: "staging" })),
    "OKM1120",
    'warnings() does not accept `"staging"` for the option `env`.',
    'Pass "development" or "production".',
  ],
  [
    "warnings: onWarning is a function",
    () => warnings(any({ onWarning: "x" })),
    "OKM1120",
    'warnings() does not accept `"x"` for the option `onWarning`.',
    "Pass a function",
  ],
  [
    "warnings: an ignore has a rule, a reason, and a target",
    () => warnings(any({ ignore: [{ rule: "unordered-limit", reason: "one row", zzz: 1 }] })),
    "OKM1120",
    "warnings() does not accept the option `zzz`.",
    "Accepted options: rule, reason, target.",
  ],
  [
    "warnings: an ignore needs a reason",
    () => warnings(any({ ignore: [{ rule: "unordered-limit" }] })),
    "OKM1120",
    "warnings() does not accept `undefined` for the option `reason`.",
    "Say why the rule is off here",
  ],
  [
    "warnings in the project config: an unknown key",
    () => assertProjectWarnings({ onWarning: () => undefined }),
    "OKM1120",
    "defineConfig({ warnings }) does not accept the option `onWarning`.",
    "Accepted options: levels, ignore.",
  ],
  [
    "sessionSettings: an unknown option",
    () => sessionSettings({}, BAD),
    "OKM1120",
    "sessionSettings() does not accept the option `zzz`.",
    "Accepted options: role, roles, signed, hatches.",
  ],
  [
    "sessionSettings: an unknown key in a setting",
    () => sessionSettings({ user: any({ name: "app.user", type: "uuid", zzz: 1 }) }),
    "OKM1120",
    "sessionSettings(user) does not accept the option `zzz`.",
    "Accepted options: name, type, required.",
  ],
  [
    "okid: an unknown option",
    () => okid(BAD),
    "OKM1120",
    "okid() does not accept the option `zzz`.",
    "Accepted options: length, prefix",
  ],
  [
    "okid: a flag takes true or false",
    () => okid(any({ sortable: "yes" })),
    "OKM1120",
    'okid() does not accept `"yes"` for the option `sortable`.',
    "Pass true or false.",
  ],
  [
    "named: an unknown option",
    () => named(BAD),
    "OKM1120",
    "named() does not accept the option `zzz`.",
    "Accepted options: max.",
  ],
  [
    "watch(): an unknown option",
    () => watch(BAD),
    "OKM1120",
    "watch() does not accept the option `zzz`.",
    "Accepted options: notify, feed.",
  ],
  [
    "watch(): the old option push",
    () => watch(any({ push: false })),
    "OKM1120",
    "watch() does not accept the option `push`.",
    "requirePush: true",
  ],
  [
    "watch(): notify takes false",
    () => watch(any({ notify: true })),
    "OKM1120",
    "watch() does not accept `true` for the option `notify`.",
    "Pass notify: false",
  ],
  [
    "watch(): an unknown key in feed",
    () => watch(any({ feed: { keep: "7d", zzz: 1 } })),
    "OKM1120",
    "watch({ feed }) does not accept the option `zzz`.",
    "Accepted options: keep.",
  ],
  [
    "watch(): a feed is an object",
    () => watch(any({ feed: "7d" })),
    "OKM1120",
    'watch() does not accept `"7d"` for the option `feed`.',
    'feed: { keep: "7d" }',
  ],
];

/** Refusals that happen when a client connects. The URL is never dialed. */
const CONNECTING: readonly Case[] = [
  [
    "topology: an unknown key",
    () => connect(topology(any({ primary: URL_, ...BAD })), any({ schema: app })),
    "OKM1120",
    "topology() does not accept the option `zzz`.",
    "Accepted options: primary, replicas.",
  ],
  [
    "topology: an unknown key in routing",
    () => connect(topology(any({ primary: URL_, routing: BAD })), any({ schema: app })),
    "OKM1120",
    "topology({ routing }) does not accept the option `zzz`.",
    "Accepted options: probe, select, fallback, consistency, maxLag.",
  ],
  [
    "topology: an unknown key in a replica",
    () =>
      connect(
        topology(any({ primary: URL_, replicas: [{ url: URL_, ...BAD }] })),
        any({ schema: app }),
      ),
    "OKM1120",
    "replicas[0] does not accept the option `zzz`.",
    "Accepted options: url, weight, name, pool, ssl.",
  ],
  [
    "topology: an unknown key in a replica pool",
    () =>
      connect(
        topology(any({ primary: URL_, replicas: [{ url: URL_, pool: { max: 1, ...BAD } }] })),
        any({ schema: app }),
      ),
    "OKM1120",
    "replicas[0].pool does not accept the option `zzz`.",
    "Accepted options: max.",
  ],
  [
    "topology: a replica weight is above 0",
    () =>
      connect(
        topology(any({ primary: URL_, replicas: [{ url: URL_, weight: 0 }] })),
        any({ schema: app }),
      ),
    "OKM1120",
    "replicas[0].weight must be a positive number.",
    "Pass weight: 2",
  ],
  [
    "topology: replicas are a list",
    () => connect(topology(any({ primary: URL_, replicas: "x" })), any({ schema: app })),
    "OKM1120",
    'topology() does not accept `"x"` for the option `replicas`.',
    "Pass a list of URLs",
  ],
];

async function refusal(run: () => unknown): Promise<OkmError> {
  let error: unknown;
  try {
    await run();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(OkmError);
  return error as OkmError;
}

function check(error: OkmError, [, , code, message, fix]: Case): void {
  expect(error.code).toBe(code);
  expect(error.message).toContain(message);
  expect(error.fix.summary).toContain(fix);
  expect(error.fix.summary).not.toBe("Change the value so it passes the check.");
  expect(error.fix.summary).not.toBe("Pass the value the message says this call takes.");
}

test("the write path and the client calls refuse what they do not take", async () => {
  const wrong: string[] = [];
  await withClient("PGlite", app, async (client) => {
    const db = client as unknown as Db;
    for (const item of CLIENT) {
      try {
        check(await refusal(() => item[1](db)), item);
      } catch (failed) {
        wrong.push(`${item[0]}: ${(failed as Error).message.split("\n")[0]}`);
      }
    }
  });
  expect(wrong).toEqual([]);
});

test("the observers, warnings, settings, ids, and table setups refuse what they do not take", async () => {
  for (const item of BUILDERS) {
    const error = await refusal(item[1] as () => unknown);
    try {
      check(error, item);
    } catch (failed) {
      throw new Error(`${item[0]}: ${(failed as Error).message}`);
    }
  }
});

test("topology() refuses an unknown key, a bad replica, and a bad pool when it connects", async () => {
  for (const item of CONNECTING) {
    const error = await refusal(item[1] as () => unknown);
    try {
      check(error, item);
    } catch (failed) {
      throw new Error(`${item[0]}: ${(failed as Error).message}`);
    }
  }
});

test("procedure.run refuses an unknown option, a bad signal, and an argument it does not declare", async () => {
  await withClient("PGlite", app, async (client) => {
    const run = (args: unknown, options?: unknown): unknown =>
      (PROCEDURE as unknown as { run(db: object, args: unknown, options?: unknown): unknown }).run(
        client,
        args,
        options,
      );
    const cases: readonly Case[] = [
      [
        "run: an unknown option",
        () => run({ amount: 1 }, BAD),
        "OKM1120",
        "run() does not accept the option `zzz`.",
        "Accepted options: timeout, signal, onNotice.",
      ],
      [
        "run: signal takes an AbortSignal",
        () => run({ amount: 1 }, { signal: "x" }),
        "OKM1120",
        'run() does not accept `"x"` for the option `signal`.',
        "Pass an AbortSignal.",
      ],
      [
        "run: onNotice takes a function",
        () => run({ amount: 1 }, { onNotice: "x" }),
        "OKM1120",
        'run() does not accept `"x"` for the option `onNotice`.',
        "Pass a function",
      ],
      [
        "run: an argument the procedure does not declare",
        () => run({ amount: 1, amout: 2 }),
        "OKM1120",
        "does not accept the option `amout`.",
        "Did you mean `amount`?",
      ],
    ];
    for (const item of cases) {
      const error = await refusal(item[1] as () => unknown);
      try {
        check(error, item);
      } catch (failed) {
        throw new Error(`${item[0]}: ${(failed as Error).message}`);
      }
    }
  });
});
