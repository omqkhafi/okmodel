/**
 * Event-trigger declarations, without a server.
 *
 * The function shape, login, tags, enableRls, and plan order are checked
 * here. Firing is in the Postgres file.
 */

import { expect, test } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { OkmError } from "../src/contracts/error.js";
import "../src/dialects/pg/event/index.js";
import {
  auditDdl,
  enableRls,
  guardDdl,
  notifyDdl,
  Enabled,
  Guard,
} from "../src/dialects/pg/event/index.js";
import {
  eventTriggerType,
  fn,
  trigger,
  triggerType,
  voidType,
} from "../src/dialects/pg/fn/index.js";
import { schema, table, t, sql } from "../src/dialects/pg/index.js";
import { resolveRoleTokens, roleToken } from "../src/dialects/pg/event/tags.js";
import "../src/dialects/pg/policy.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { schemaAdvice } from "../src/tooling/migrate/schema-rules.js";

test("login and a shared-object tag are OKM1931", () => {
  const fnName = fn("nope", {
    returns: eventTriggerType,
    language: "plpgsql",
    body: sql`begin end`,
  });
  expect(
    capture(() =>
      trigger("locks", { kind: "event", event: "login" as "ddl_command_end", calls: fnName }),
    ).message,
  ).toContain("BUG #19488");
  expect(
    capture(() =>
      trigger("roles", {
        kind: "event",
        event: "ddl_command_end",
        tags: ["CREATE ROLE"],
        calls: fnName,
      }),
    ).message,
  ).toContain("0A000");
});

test("an event trigger function must be plpgsql, with no arguments, returning event_trigger", () => {
  const sqlFn = fn("not_plpgsql", {
    returns: eventTriggerType,
    language: "sql",
    body: sql`begin atomic select 1; end`,
  });
  const args = fn("with_args", {
    returns: eventTriggerType,
    language: "plpgsql",
    arguments: [{ name: "n", type: t.integer() }],
    body: sql`begin end`,
  });
  const wrong = fn("returns_void", {
    returns: voidType,
    language: "plpgsql",
    dependsOn: [],
    body: sql`begin end`,
  });
  const good = fn("good_evt", {
    returns: eventTriggerType,
    language: "plpgsql",
    body: sql`begin end`,
  });
  const built = schema({
    tables: [],
    functions: [sqlFn, args, good],
    triggers: [trigger("uses_good", { kind: "event", event: "ddl_command_end", calls: good })],
  }).catalog;
  expect(built.objects.some((object) => object.kind === "eventTrigger")).toBe(true);
  expect(
    capture(
      () =>
        schema({
          tables: [],
          functions: [sqlFn],
          triggers: [
            trigger("uses_sql", { kind: "event", event: "ddl_command_end", calls: sqlFn }),
          ],
        }).catalog,
    ).message,
  ).toContain("plpgsql");
  expect(
    capture(
      () =>
        schema({
          tables: [],
          functions: [args],
          triggers: [
            trigger("uses_args", { kind: "event", event: "ddl_command_end", calls: args }),
          ],
        }).catalog,
    ).message,
  ).toContain("42P13");
  expect(
    capture(
      () =>
        schema({
          tables: [],
          functions: [wrong],
          triggers: [
            trigger("uses_void", { kind: "event", event: "ddl_command_end", calls: wrong }),
          ],
        }).catalog,
    ).message,
  ).toContain("42P17");
});

test("a tag the event cannot see is OKM2129", () => {
  const good = fn("tag_fn", {
    returns: eventTriggerType,
    language: "plpgsql",
    body: sql`begin end`,
  });
  const built = schema({
    tables: [],
    functions: [good],
    triggers: [
      trigger("drop_only", {
        kind: "event",
        event: "sql_drop",
        tags: ["CREATE TABLE"],
        calls: good,
      }),
    ],
  });
  const advice = schemaAdvice({ catalog: built.catalog, model: built.model }, [], {});
  expect(advice.advice.some((item) => item.code === "OKM2129")).toBe(true);
});

test("enableRls defaults rls on and refuses rls false", () => {
  const notes = table("notes", { id: t.identity() });
  const covered = schema({
    tables: [notes],
    triggers: [enableRls({ schemas: ["public"] })],
  }).catalog;
  const tableObject = covered.objects.find((object) => object.kind === "table");
  expect(tableObject?.kind === "table" && tableObject.definition.rowSecurity?.enable).toBe(true);
  const blocked = table("blocked", { id: t.identity() }, { rls: false });
  expect(
    capture(
      () =>
        schema({
          tables: [blocked],
          triggers: [enableRls({ schemas: ["public"] })],
        }).catalog,
    ).message,
  ).toContain("rls: false");
});

test("enableRls follows a non-public covered schema", () => {
  const audit = auditDdl({ into: "billing" });
  const covered = schema({
    tables: [audit.transactions, audit.commands],
    triggers: [enableRls({ schemas: ["billing"] }), audit],
  }).catalog;
  const tx = covered.objects.find(
    (object) => object.kind === "table" && object.identity.name === "ddl_tx",
  );
  expect(
    tx?.kind === "table" && tx.identity.namespace.form === "static" && tx.identity.namespace.name,
  ).toBe("billing");
  expect(tx?.kind === "table" && tx.definition.rowSecurity?.enable).toBe(true);

  const open = table("open_notes", { id: t.identity() }, { rls: false });
  const left = schema({
    tables: [open, audit.transactions, audit.commands],
    triggers: [enableRls({ schemas: ["billing"] }), audit],
  }).catalog;
  const notes = left.objects.find(
    (object) => object.kind === "table" && object.identity.name === "open_notes",
  );
  expect(notes?.kind === "table" ? notes.definition.rowSecurity : "missing").toBeUndefined();

  const source = audit.transactions;
  const blocked = {
    ...source,
    options: { ...source.options, rls: false as const },
  };
  expect(
    capture(
      () =>
        schema({
          tables: [blocked, audit.commands],
          triggers: [enableRls({ schemas: ["billing"] }), audit],
        }).catalog,
    ).message,
  ).toContain("schema billing");
});

test("event triggers are created last and dropped first", () => {
  const notes = table("notes", { id: t.identity(), title: t.text() });
  const good = fn("plan_fn", {
    returns: eventTriggerType,
    language: "plpgsql",
    body: sql`begin end`,
  });
  const trig = trigger("plan_evt", { kind: "event", event: "ddl_command_end", calls: good });
  const after = schema({ tables: [notes], functions: [good], triggers: [trig] }).catalog;
  const created = planMigration({ before: catalog([]), after, name: "add" });
  const kinds = created.steps.map((step) => step.kind);
  expect(kinds.indexOf("create-function")).toBeLessThan(kinds.indexOf("create-event-trigger"));
  expect(kinds.indexOf("create-event-trigger")).toBe(kinds.lastIndexOf("create-event-trigger"));
  expect(kinds.at(-1) === "create-event-trigger" || kinds.at(-2) === "create-event-trigger").toBe(
    true,
  );
  const dropped = planMigration({ before: after, after: catalog([]), name: "remove" });
  expect(dropped.steps[0]?.kind).toBe("drop-event-trigger");
});

test("enabled is an alter and a body change is drop plus create", () => {
  const good = fn("mode_fn", {
    returns: eventTriggerType,
    language: "plpgsql",
    body: sql`begin end`,
  });
  const on = schema({
    tables: [],
    functions: [good],
    triggers: [
      trigger("mode_evt", {
        kind: "event",
        event: "ddl_command_end",
        calls: good,
        enabled: Enabled.origin,
      }),
    ],
  }).catalog;
  const off = schema({
    tables: [],
    functions: [good],
    triggers: [
      trigger("mode_evt", {
        kind: "event",
        event: "ddl_command_end",
        calls: good,
        enabled: Enabled.off,
      }),
    ],
  }).catalog;
  const altered = planMigration({ before: on, after: off, name: "disable" });
  expect(altered.steps.map((step) => step.kind)).toContain("alter-event-trigger");
  expect(altered.steps.some((step) => step.kind === "drop-event-trigger")).toBe(false);
  const other = fn("other_fn", {
    returns: eventTriggerType,
    language: "plpgsql",
    body: sql`begin end`,
  });
  const moved = schema({
    tables: [],
    functions: [good, other],
    triggers: [trigger("mode_evt", { kind: "event", event: "sql_drop", calls: other })],
  }).catalog;
  const replaced = planMigration({ before: on, after: moved, name: "swap" });
  const replacedKinds = replaced.steps.map((step) => step.kind);
  expect(replacedKinds).toContain("drop-event-trigger");
  expect(replacedKinds).toContain("create-event-trigger");
});

test("presets compile and auditDdl has no keep scheduler", () => {
  const notes = table("notes", { id: t.identity() });
  const audit = auditDdl();
  const built = schema({
    tables: [notes, audit.transactions, audit.commands],
    triggers: [
      guardDdl({ block: Guard.roles, allow: ["migration"] }),
      guardDdl({ block: [Guard.drops, Guard.rewrites] }),
      notifyDdl({ channel: "schema_changed", tags: ["ALTER TABLE"] }),
      audit,
    ],
  }).catalog;
  const names = built.objects
    .filter((object) => object.kind === "eventTrigger")
    .map((object) => object.identity.name)
    .sort();
  expect(names).toEqual([
    "okm_audit_drop",
    "okm_audit_end",
    "okm_guard_drops",
    "okm_guard_manual",
    "okm_guard_rewrites",
    "okm_notify_ddl",
  ]);
  const fnBody = built.objects.find(
    (object) => object.kind === "function" && object.identity.name === "okm_audit_ddl",
  );
  expect(fnBody?.kind === "function" && fnBody.definition.security).toBe("definer");
  expect(fnBody?.kind === "function" && fnBody.definition.body.includes("pg_cron")).toBe(false);
});

test("transition tables are after, statement, one event", () => {
  const notes = table("notes", { id: t.identity() });
  const rowFn = fn("row_fn", {
    returns: triggerType,
    language: "plpgsql",
    dependsOn: [notes],
    body: sql`begin return null; end`,
  });
  expect(
    capture(
      () =>
        schema({
          tables: [notes],
          functions: [rowFn],
          triggers: [
            trigger("bad_ref", {
              on: notes,
              timing: "before",
              events: ["insert"],
              level: "statement",
              referencing: { new: "new_rows" },
              calls: rowFn,
            }),
          ],
        }).catalog,
    ).code,
  ).toBe("OKM1931");
});

function capture(run: () => unknown): OkmError {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected OkmError");
}

test("a role token quotes the name as a literal and leaves other names as they were", () => {
  const names = new Map([
    ["plain", "app_user"],
    ["quoted", "it's"],
    ["slashed", String.raw`a\b'c`],
  ]);
  const check = (key: string): string => `pg_has_role(session_user, '${roleToken(key)}', 'usage')`;
  // No quote and no backslash: the text a plan golden holds today.
  expect(resolveRoleTokens(check("plain"), names, "g")).toBe(
    "pg_has_role(session_user, 'app_user', 'usage')",
  );
  expect(resolveRoleTokens(check("quoted"), names, "g")).toBe(
    "pg_has_role(session_user, 'it''s', 'usage')",
  );
  // A backslash makes the whole literal an E string, so either setting reads it the same.
  expect(resolveRoleTokens(check("slashed"), names, "g")).toBe(
    String.raw`pg_has_role(session_user, E'a\\b''c', 'usage')`,
  );
  // A token inside a longer literal keeps the doubled quote, and a bare owner field is the name.
  expect(resolveRoleTokens(`'role {okm_role:quoted} ok'`, names, "g")).toBe(`'role it''s ok'`);
  expect(resolveRoleTokens(`'a ''{okm_role:quoted}'' b'`, names, "g")).toBe(`'a ''it''s'' b'`);
  expect(resolveRoleTokens("okm_role:plain", names, "g")).toBe("app_user");
  // One pass: a name that looks like a token is not replaced again.
  const echo = new Map([
    ["a", "{okm_role:b}"],
    ["b", "no"],
  ]);
  expect(resolveRoleTokens("'{okm_role:a}' {okm_role:a}", echo, "g")).toBe(
    "'{okm_role:b}' {okm_role:b}",
  );
});
