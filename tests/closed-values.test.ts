/**
 * Old strings for a closed set are refused, and the fix names the constant.
 *
 * `t.id` uses OKM1060. Every other refusal here is OKM1120. The constant itself is accepted.
 */

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Neon } from "../src/adapters/pg/neon.js";
import { OkmError } from "../src/contracts/error.js";
import { Enabled, Guard, guardDdl } from "../src/dialects/pg/event/index.js";
import { eventTriggerType, fn, trigger } from "../src/dialects/pg/fn/index.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { Deferrable, schema, t, table, sql } from "../src/dialects/pg/index.js";
import { MAXVALUE, MINVALUE } from "../src/dialects/pg/partition.js";
import { Moves, sequence } from "../src/dialects/pg/seq/index.js";
import { Populate, materializedView } from "../src/dialects/pg/view/index.js";
import { Ssl, sslFor } from "../src/runtime/connect-options.js";
import { build as lockFind } from "../src/runtime/lock.js";
import { topology } from "../src/runtime/pg/topology.js";
import { connectTopology } from "../src/runtime/topology.js";
import { connect as connectNeon } from "../src/runtime/pg/neon.js";
import { Lock, Wait } from "../src/runtime/pg/lock.js";
import { watch } from "../src/runtime/pg/watch.js";
import { archivable } from "../src/runtime/traits/index.js";
import { Consistency, Fallback, Select } from "../src/runtime/topology.js";
import { readClaim } from "../src/runtime/write.js";
import { okid } from "../src/runtime/ids/okid-generator.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { plan } from "../src/tooling/migrate/api.js";
import { repoRoot } from "../scripts/root.js";

const notes = table("notes", { id: t.integer().primaryKey(), title: t.text() });
const app = schema({ tables: [notes] });
const root = repoRoot();
const cli = join(root, "src/tooling/cli.ts");

function thrown(run: () => unknown): OkmError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected a refusal");
}

test("t.id refuses a string default and accepts supplied", () => {
  const none = thrown(() => t.id({ default: "none" as never }));
  expect(none.code).toBe("OKM1060");
  expect(none.fix.summary).toContain("supplied: true");
  const word = thrown(() => t.id({ default: "uuidv7" as never }));
  expect(word.fix.summary).toContain("uuidv7");
  expect(t.id({ supplied: true }).state.omitUpdate).toBe(true);
});

test("deferrable refuses a string and accepts Deferrable.initiallyImmediate", () => {
  const refused = thrown(() =>
    schema({
      tables: [
        notes,
        table(
          "posts",
          { authorId: t.integer() },
          {
            foreignKeys: () => ({
              posts_author: {
                columns: ["authorId"],
                references: { table: "notes", columns: ["id"] },
                deferrable: "immediate" as never,
              },
            }),
          },
        ),
      ],
    }),
  );
  expect(refused.code).toBe("OKM1120");
  expect(refused.fix.summary).toContain("Deferrable.initiallyImmediate");
  const built = schema({
    tables: [
      notes,
      table(
        "posts",
        { authorId: t.integer() },
        {
          foreignKeys: () => ({
            posts_author: {
              columns: ["authorId"],
              references: { table: "notes", columns: ["id"] },
              deferrable: Deferrable.initiallyImmediate,
            },
          }),
        },
      ),
    ],
  });
  expect(renderCatalog(built.catalog, "public").join("\n")).toContain(
    "deferrable initially immediate",
  );
});

test("guard, enabled, and event_trigger refuse the old words", () => {
  const guard = thrown(() => guardDdl({ block: "drops" as never }));
  expect(guard.code).toBe("OKM1120");
  expect(guard.fix.summary).toContain("Guard.drops");
  expect(guardDdl({ block: Guard.drops })).toBeDefined();
  const body = fn("log_ddl", {
    returns: eventTriggerType,
    language: "plpgsql",
    body: sql`begin end`,
  });
  const enabled = thrown(() => {
    void schema({
      tables: [],
      functions: [body],
      triggers: [
        trigger("log_ddl", {
          kind: "event",
          event: "ddl_command_end",
          calls: body,
          enabled: true as never,
        }),
      ],
    }).catalog;
  });
  expect(enabled.fix.summary).toContain("Enabled.origin");
  const kept = schema({
    tables: [],
    functions: [body],
    triggers: [
      trigger("log_ddl", {
        kind: "event",
        event: "ddl_command_end",
        calls: body,
        enabled: Enabled.origin,
      }),
    ],
  });
  expect(kept.catalog.objects.some((object) => object.kind === "eventTrigger")).toBe(true);
  const returns = thrown(() =>
    fn("other", {
      returns: "event_trigger" as never,
      language: "plpgsql",
      body: sql`begin end`,
    }),
  );
  expect(returns.fix.summary).toContain("eventTriggerType");
});

test("ssl, a write claim, and a read lock refuse the old strings", () => {
  const ssl = thrown(() => sslFor("pg", "prefer" as never));
  expect(ssl.fix.summary).toContain("Ssl.require");
  expect(sslFor("pg", Ssl.require)).toEqual({ rejectUnauthorized: false });
  expect(sslFor("postgres", Ssl.require)).toBe("require");
  expect(sslFor("bun", Ssl.verifyFull)).toBe("verify-full");
  const claim = thrown(() => readClaim({ lock: "skip", limit: 1 }));
  expect(claim.fix.summary).toContain("Wait.skip");
  const wait = thrown(() => readClaim({ wait: "skip", limit: 1 }));
  expect(wait.fix.summary).toContain("Wait.skip");
  expect(readClaim({ wait: Wait.skip, limit: 1 })).toBe(1);
  const lock = thrown(() =>
    lockFind({ pool: {} } as never, "notes", { lock: "update", limit: 1 } as never, {}, undefined),
  );
  expect(lock.fix.summary).toContain("Lock.update");
  expect(Lock.update["~lock"]).toBe("update");
  expect(Wait.skip["~wait"]).toBe("skip");
});

test("neon mode, watch push, archivable strategy, and routing strings are refused", async () => {
  const mode = await connectNeon("postgres://u:p@ep.neon.invalid/db", {
    schema: app,
    mode: "http",
  } as never).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(mode).toBeInstanceOf(OkmError);
  expect((mode as OkmError).fix.summary).toContain("Neon.http");
  expect(Neon.ws["~neon"]).toBe("ws");
  const setup = thrown(() => watch({ push: false } as never));
  expect(setup.fix.summary).toContain("notify: false");
  expect(watch({ notify: false })).toMatchObject({ push: false });
  const strategy = thrown(() => archivable({ strategy: "table" } as never));
  expect(strategy.fix.summary).toContain("strategy");
  const open = () =>
    ({
      execute: () => Promise.reject(new Error("stub")),
      close: () => Promise.resolve(),
    }) as never;
  const select = await connectTopology(
    { primary: "postgres://primary/db" },
    { schema: app, routing: { select: "weighted" as never } },
    open,
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(select).toBeInstanceOf(OkmError);
  expect((select as OkmError).fix.summary).toContain("Select.weighted");
  const consistency = await connectTopology(
    { primary: "postgres://primary/db" },
    { schema: app, routing: { consistency: "session" as never } },
    open,
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((consistency as OkmError).fix.summary).toContain("Consistency.session");
  const fallback = await connectTopology(
    { primary: "postgres://primary/db" },
    { schema: app, routing: { fallback: "primary" as never } },
    open,
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((fallback as OkmError).fix.summary).toContain("Fallback.primary");
  expect(
    topology({
      primary: "postgres://primary/db",
      routing: {
        select: Select.weighted,
        consistency: Consistency.session,
        fallback: Fallback.primary,
      },
    })["~feature"],
  ).toBe("topology");
});

test("sequence moves, a materialized view, and partition bounds", () => {
  const moves = thrown(() => sequence("n").column({ moves: "renumber" as never }));
  expect(moves.fix.summary).toContain("Moves.renumber");
  expect(sequence("n").column({ moves: Moves.renumber })).toBeDefined();
  const titles = materializedView("titles", { tables: [notes], populate: "later" as never }, (q) =>
    q.sql({
      columns: [{ name: "id", type: t.integer() }],
      query: sql`select id from notes`,
    }),
  );
  const populate = thrown(() => schema({ tables: [notes], views: [titles] }).catalog);
  expect(populate.fix.summary).toContain("Populate.later");
  const kept = materializedView("kept", { tables: [notes], populate: Populate.later }, (q) =>
    q.sql({
      columns: [{ name: "id", type: t.integer() }],
      query: sql`select id from notes`,
    }),
  );
  expect(schema({ tables: [notes], views: [kept] }).catalog).toBeDefined();
  expect(Object.isFrozen(MINVALUE)).toBe(true);
  expect(Object.isFrozen(MAXVALUE)).toBe(true);
  const bounds: readonly object[] = [MINVALUE, MAXVALUE];
  expect(bounds[0] === bounds[1]).toBe(false);
});

test("sessionSettings refuses a mistyped required key", () => {
  const error = thrown(() =>
    sessionSettings({ userId: { name: "app.user_id", type: "uuid", requird: true } as never }),
  );
  expect(error.code).toBe("OKM1120");
  expect(error.message).toContain("requird");
  expect(error.fix.summary).toContain("required");
});

test("okid({ length: 0 }) is OKM1120 at the call", () => {
  const error = thrown(() => okid({ length: 0 }));
  expect(error.code).toBe("OKM1120");
  expect(error.message).toContain("length");
  expect(error.fix.summary).toContain("integer");
});

test(".generated() refuses a build that is not a function", () => {
  const error = thrown(() => t.text().generated("sql" as never));
  expect(error.code).toBe("OKM1120");
  expect(error.message).toContain(".generated()");
  expect(error.fix.summary).toContain("function");
});

test("migrate plan refuses allowProtected and a lockTimeout that is not a duration", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "okm-flags-"));
  const protectedFlag = await plan("init", { cwd, allowProtected: "yes" as never }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(protectedFlag).toBeInstanceOf(OkmError);
  expect((protectedFlag as OkmError).code).toBe("OKM1120");
  expect((protectedFlag as OkmError).message).toContain("allowProtected");
  expect((protectedFlag as OkmError).fix.summary).toContain("true or false");
  const timeout = await plan("init", { cwd, lockTimeout: "later" }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(timeout).toBeInstanceOf(OkmError);
  expect((timeout as OkmError).code).toBe("OKM1120");
  expect((timeout as OkmError).message).toContain("lockTimeout");
});

test("okm check and migrate apply refuse protected: yes in a config file", () => {
  const cwd = mkdtempSync(join(tmpdir(), "okm-protected-"));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, t, table } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
      'const notes = table("notes", { id: t.identity(), title: t.text() });',
      "export const app = schema({ tables: [notes] });",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      '  migrations: "./migrations",',
      '  targets: { prod: { url: "postgres://okm:okm@127.0.0.1:1/okm", protected: "yes" } },',
      "});",
      "",
    ].join("\n"),
  );
  mkdirSync(join(cwd, "migrations"));
  for (const args of [
    [cli, "check", "--json"],
    [cli, "migrate", "apply", "--json"],
  ]) {
    const proc = spawnSync("bun", args, { cwd, encoding: "utf8" });
    expect(proc.status).not.toBe(0);
    const text = `${proc.stdout}\n${proc.stderr}`;
    expect(text).toContain("OKM1120");
    expect(text).toContain("protected");
  }
});

test("a generated column still accepts a function", () => {
  expect(() => t.integer().generated(() => 1 as never)).not.toThrow();
});
