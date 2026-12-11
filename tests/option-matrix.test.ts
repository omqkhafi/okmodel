/**
 * Every option an app can write is either accepted, a type error, or a coded refusal. Nothing
 * is silently dropped (decision:connect-closes-its-keys-per-driver).
 *
 * Each row writes one form past the types, the way a JavaScript caller does, and names the
 * code it must raise. A removed function is not refused by name: the member is gone, so a
 * call is a native `TypeError`. A library option okmodel does not model goes in `driver`.
 */

import { expect, test } from "bun:test";

import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { listen } from "../src/runtime/pg/listen.js";
import { named } from "../src/runtime/pg/named.js";
import { connect as connectNeon } from "../src/runtime/pg/neon.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { connect as connectPostgresJs } from "../src/runtime/pg/postgresjs.js";
import { topology } from "../src/runtime/pg/topology.js";

const any = (value: unknown): never => value as never;
const URL_ = "postgres://okm:okm@127.0.0.1:1/okm";
const notes = table("notes", { id: t.identity(), title: t.text() });
const app = schema({ tables: [notes] });

/** A pool that answers every statement with a server version and nothing else. */
function pool(): DriverPool {
  return {
    capabilities: { transactions: "interactive", stream: false, listen: false, cancel: false },
    execute: () => Promise.resolve({ rows: [["170000", "PostgreSQL 17"]], count: 1, notices: [] }),
    batch: () => Promise.resolve([]),
    stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
    close: () => Promise.resolve(),
  } as unknown as DriverPool;
}

/** What `run` threw, or what its promise rejected with. */
async function failure(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** `run` must be refused with `code`, and the message must be one sentence naming `part`. */
async function refused(code: string, part: string, run: () => unknown): Promise<OkmError> {
  const error = await failure(run);
  expect(error).toBeInstanceOf(OkmError);
  const failed = error as OkmError;
  expect(failed.code).toBe(code);
  expect(failed.message).toContain(part);
  expect(failed.fix.summary.length).toBeGreaterThan(0);
  return failed;
}

const drivers: Record<string, (options: object) => unknown> = {
  postgresjs: (options) => connectPostgresJs(pool(), any(options)),
  pg: (options) => connectPg(pool(), any(options)),
  bun: (options) => connectBun(pool(), any(options)),
  neon: (options) => connectNeon(pool(), any(options)),
  pglite: (options) => connectPglite(pool(), any(options)),
};

for (const [name, connect] of Object.entries(drivers)) {
  test(`connect() on ${name}: a removed or misshapen option is refused, never ignored`, async () => {
    const rows: [object, string][] = [
      [{ namedMax: 4 }, "does not accept the option `namedMax`."],
      [{ routing: { probe: "1s" } }, "does not accept the option `routing`."],
      [{ onWrite: () => 1 }, "does not accept a function for the option `onWrite`."],
      [{ onQuery: () => 1 }, "does not accept a function for the option `onQuery`."],
      [{ session: { nope: 1 } }, "does not accept a plain object for the option `session`."],
      [{ errors: { nope: 1 } }, "connect({ errors }) does not accept the option `nope`."],
      [{ maxx: 3 }, "does not accept the option `maxx`."],
      [{ timeouts: { bogus: 1 } }, "connect({ timeouts }) does not accept the option `bogus`."],
      [{ observe: { onNotice() {} } }, "does not accept a plain object for the option `observe`."],
      [{ hookm: [] }, "does not accept the option `hookm`."],
      [{ warnings: 5 }, "does not accept `5` for the option `warnings`."],
      [
        { generators: { uuidv5() {} } },
        "connect({ generators }) does not accept the option `uuidv5`.",
      ],
    ];
    if (name !== "pglite") {
      rows.push(
        [{ prepared: "named" }, 'does not accept `"named"` for the option `prepared`.'],
        [{ prepared: "bogus" }, 'does not accept `"bogus"` for the option `prepared`.'],
      );
    }
    for (const [extra, part] of rows) {
      const failed = await refused("OKM1120", part, () => connect({ schema: app, ...extra }));
      if ("hookm" in extra) expect(failed.fix.summary).toContain("Use `observe`");
    }
    await refused("OKM1120", "needs an options object", () => (connect as () => unknown)());
    await refused("OKM1120", "needs a schema", () => connect({}));
    const passed = (await connect({ schema: app, driver: { prepare: false } })) as {
      close(): Promise<void>;
    };
    await passed.close();
  });

  test(`connect() on ${name}: a limits key or value that is not one is refused when connected`, async () => {
    for (const limits of [{ nope: 1 }, { max: -1 }, { find: 0 }]) {
      await refused("OKM1120", "connect({ limits })", async () => {
        const db = (await connect({ schema: app, limits })) as { connected: Promise<unknown> };
        await db.connected;
      });
    }
  });
}

test("connect() on PGlite refuses a key that driver cannot use", async () => {
  await refused("OKM1120", "does not accept the option `max`", () =>
    connectPglite(pool(), any({ schema: app, max: 1 })),
  );
  await refused("OKM1120", "does not accept the option `ssl`", () =>
    connectPglite(pool(), any({ schema: app, ssl: true })),
  );
  await refused("OKM1120", "does not accept the option `listenUrl`", () =>
    connectPglite(pool(), any({ schema: app, listenUrl: URL_ })),
  );
  await refused("OKM1120", "does not accept the option `prepared`", () =>
    connectPglite(pool(), any({ schema: app, prepared: false })),
  );
  const error = await refused("OKM1120", "does not accept the option `maxx`", () =>
    connectPostgresJs(pool(), any({ schema: app, maxx: 3 })),
  );
  expect(error.fix.summary).toContain("Did you mean `max`?");
});

test("the target is a URL, a pool, or topology(): a bare { primary, replicas } is refused", async () => {
  await refused("OKM1120", "does not accept a plain object for its target", () =>
    connectPostgresJs(any({ primary: URL_, replicas: [URL_] }), any({ schema: app })),
  );
  await refused("OKM1120", "does not accept the option `nope`", () =>
    connectPostgresJs(
      topology(any({ primary: URL_, replicas: [], nope: 1 })),
      any({ schema: app }),
    ),
  );
});

test("schema(): an option that is not one is OKM1120, a codec that is not one is OKM1120", async () => {
  for (const key of ["nope", "validation", "style"]) {
    await refused("OKM1120", `schema() does not accept the option \`${key}\``, () =>
      schema(any({ tables: [notes], [key]: true })),
    );
  }
  await refused("OKM1120", "schema() does not accept a plain object for the option `codecs`", () =>
    schema(any({ tables: [notes], codecs: { nope: 1 } })),
  );
});

test("table(): a key that is not an option is OKM1120, a value an option does not take is OKM1120", async () => {
  for (const key of ["nope", "validation", "style"]) {
    await refused("OKM1120", `Table a does not accept the option \`${key}\``, () =>
      schema(any({ tables: [table("a", { id: t.identity() }, any({ [key]: true }))] })),
    );
  }
  const values: readonly [string, unknown, string][] = [
    ["watch", true, "`true`"],
    ["watch", {}, "a plain object"],
    ["watch", null, "`null`"],
    ["watch", [], "an array"],
    ["watch", () => 1, "a function"],
    ["watch", { "~feature": "partition" }, "a partition() value"],
    ["partition", {}, "a plain object"],
    ["partition", true, "`true`"],
    ["validate", { title: [] }, "a plain object"],
    ["traits", [{ nope: 1 }], "a plain object"],
  ];
  for (const [key, value, what] of values) {
    await refused("OKM1120", `does not accept ${what} for the option \`${key}\``, () =>
      schema(any({ tables: [table("a", { id: t.identity() }, any({ [key]: value }))] })),
    );
  }
});

test("a column builder takes the options it lists and refuses the rest", async () => {
  const builders: Record<string, () => unknown> = {
    text: () => (t.text as (...args: unknown[]) => unknown)({ nope: 1 }),
    varchar: () => (t.varchar as (...args: unknown[]) => unknown)(5, { nope: 1 }),
    integer: () => (t.integer as (...args: unknown[]) => unknown)({ nope: 1 }),
    identity: () => (t.identity as (...args: unknown[]) => unknown)({ nope: 1 }),
    timestamptz: () => (t.timestamptz as (...args: unknown[]) => unknown)({ nope: 1 }),
  };
  for (const [name, build] of Object.entries(builders)) {
    await refused("OKM1120", `t.${name}() does not accept the option \`nope\``, build);
  }
  await refused("OKM1120", "t.numeric() does not accept a plain object for its precision", () =>
    (t.numeric as (...args: unknown[]) => unknown)({ nope: 1 }),
  );
  await refused("OKM1120", ".validate() does not accept a plain object for a rule", () =>
    t.text().validate(any([{ "~standard": {} }])),
  );
  await refused("OKM1120", ".validate() does not accept a function for its rules", () =>
    t.text().validate(any(() => 1)),
  );
});

test("named(), listen(), and the call options refuse what they do not take", async () => {
  await refused("OKM1120", "named() does not accept the option `nope`", () =>
    named(any({ nope: 1 })),
  );
  await refused("OKM1120", "named() does not accept `-1` for the option `max`", () =>
    named({ max: -1 }),
  );
  await refused("OKM1120", 'named() does not accept `"x"` for its options', () => named(any("x")));
  const db = connectPostgresJs(pool(), { schema: app });
  await refused("OKM1120", "listen() does not accept the option `nope`", () =>
    listen(db, "c", any({ nope: 1 }), () => 1).run(),
  );
  await refused("OKM1120", "find() does not accept the option `nope`", () =>
    (db as unknown as { notes: { find(options: object): unknown } }).notes.find({
      limit: 1,
      nope: 1,
    }),
  );
  await refused("OKM1120", 'does not accept `"moon"` for the option `route`', () =>
    (db as unknown as { notes: { find(options: object): unknown } }).notes.find({
      limit: 1,
      route: "moon",
    }),
  );
  await db.close();
});

test("a removed function is gone, so a call is a native TypeError", async () => {
  const db = connectPostgresJs(pool(), { schema: app }) as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  for (const name of ["guarded", "watch", "safe"]) {
    expect(db[name]).toBeUndefined();
    expect(() => (db[name] as (...args: unknown[]) => unknown)("c", () => 1)).toThrow(TypeError);
  }
  const builders = t as unknown as Record<string, unknown>;
  for (const name of ["composite", "range"]) expect(builders[name]).toBeUndefined();
  await (db as unknown as { close(): Promise<void> }).close();
});
