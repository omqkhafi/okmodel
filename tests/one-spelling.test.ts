/**
 * One spelling per schema idea.
 *
 * Each removed form and each value that used to be ignored is OKM1120.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import {
  and as exprAnd,
  call,
  col,
  isEmpty as exprIsEmpty,
} from "../src/dialects/pg/expr/index.js";
import { fn, statements, trigger } from "../src/dialects/pg/fn/index.js";
import { extension } from "../src/dialects/pg/ext/index.js";
import { sequence } from "../src/dialects/pg/seq/index.js";
import { composite } from "../src/dialects/pg/composite.js";
import { rangeType } from "../src/dialects/pg/range-type.js";
import { materializedView, view } from "../src/dialects/pg/view/index.js";
import { compositeTenancy } from "../src/runtime/tenancy/composite.js";
import { rlsTenancy } from "../src/runtime/tenancy/rls.js";
import { enableRls, Guard, guardDdl } from "../src/dialects/pg/event/presets.js";
import { index, schema, t, table, sql } from "../src/dialects/pg/index.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { sortable } from "../src/runtime/traits/index.js";
import { connect } from "../src/runtime/pg/pglite.js";

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return (error as OkmError).code;
  }
  throw new Error("expected a refusal");
}

const REMOVED = [
  "bigint",
  "identity",
  "integer",
  "text",
  "varchar",
  "timestamptz",
  "enum",
  "custom",
  "jsonb",
  "uuid",
] as const;

test("okmodel/pg keeps t and drops the direct builders", async () => {
  const entry = await import("../src/dialects/pg/index.js");
  expect(typeof entry.t.text).toBe("function");
  expect(typeof entry.t.integer).toBe("function");
  for (const name of REMOVED) {
    expect(name in entry).toBe(false);
  }
});

test("a bare string index and a hand-built call are refused", () => {
  expect(codeOf(() => index("lower(email)"))).toBe("OKM1120");
  const notes = table(
    "notes",
    { email: t.text() },
    {
      indexes: () =>
        [
          {
            columns: ["email"],
            isUnique: false,
            expression: "lower(email)",
            unique() {
              return this;
            },
          },
        ] as never,
    },
  );
  expect(codeOf(() => schema({ tables: [notes] }))).toBe("OKM1120");
});

test("time precision is an options object", () => {
  expect(codeOf(() => (t.timestamptz as (value: unknown) => unknown)(3))).toBe("OKM1120");
  expect(codeOf(() => (t.timestamptz as (value: unknown) => unknown)("x"))).toBe("OKM1120");
  expect(t.timestamptz({ precision: 3 }).state.baseType).toBe("timestamptz(3)");
  expect(codeOf(() => t.interval("decade"))).toBe("OKM1060");
});

test("references refuses the old column list and a bad action", () => {
  expect(
    codeOf(() => t.integer().references("users", { onDelete: { setNull: ["authorId"] } as never })),
  ).toBe("OKM1120");
  expect(codeOf(() => t.integer().references("users", { onDelete: 5 as never }))).toBe("OKM1120");
  expect(codeOf(() => t.integer().references("users", { onDelete: "bogus" as never }))).toBe(
    "OKM1120",
  );
  expect(codeOf(() => t.integer().references("users", { match: "bogus" as never }))).toBe(
    "OKM1120",
  );
  expect(codeOf(() => t.integer().references("users", { deferrable: "bogus" as never }))).toBe(
    "OKM1120",
  );
  expect(codeOf(() => t.integer().references("users", { table: "other" } as never))).toBe(
    "OKM1120",
  );
  const column = t.integer().references("users", {
    onDelete: { action: "set null", columns: ["authorId"] },
  });
  expect(column.state.references?.table).toBe("users");
  expect(column.state.references?.onDelete).toBe("set null");
});

test("generated, hidden, unique, checks, and fn refuse the old values", () => {
  const bare = table("notes", { n: t.integer().generated(() => "1 + 1" as never) });
  expect(codeOf(() => schema({ tables: [bare] }).catalog)).toBe("OKM1120");
  const sniffed = table("notes", {
    text: t.text().generated(() => ({ text: "hello" }) as never),
  });
  const sniffedApp = schema({ tables: [sniffed] });
  const generated = sniffedApp.catalog.objects.find(
    (object) => object.kind === "column" && object.identity.name === "text",
  );
  const expression =
    generated?.kind === "column" ? generated.definition.generated?.expression : undefined;
  expect(expression).not.toBe("hello");
  expect(codeOf(() => t.integer().generated(() => sql`1`, { stored: "no" as never }))).toBe(
    "OKM1120",
  );
  expect(codeOf(() => t.text().hidden({ filterable: "yes" as never }))).toBe("OKM1120");
  expect(codeOf(() => t.text().unique({ global: true } as never))).toBe("OKM1120");
  expect(codeOf(() => t.text().picklist(["a"], { check: "no" as never }))).toBe("OKM1120");
  const notes = table(
    "notes",
    { n: t.integer() },
    {
      checks: { n: { expression: () => sql`n > 0`, enforced: "no" } as never },
    },
  );
  expect(codeOf(() => schema({ tables: [notes] }))).toBe("OKM1120");
  expect(codeOf(() => fn("archive_old", { kind: "proc" } as never))).toBe("OKM1120");
  expect(
    codeOf(() =>
      fn("archive_old", {
        returns: t.integer(),
        language: "sql",
        body: ((_args: unknown, _query: unknown) => []) as never,
      }),
    ),
  ).toBe("OKM1120");
  const marked = fn("archive_old", {
    returns: t.integer(),
    language: "sql",
    body: statements(() => []),
  });
  expect(marked.name).toBe("archive_old");
});

test("expr and takes an array, isEmpty names isEmptyRange, and call keeps volatility", () => {
  expect(codeOf(() => exprAnd({ n: 1 } as never))).toBe("OKM1120");
  expect(codeOf(() => exprIsEmpty())).toBe("OKM1120");
  const stable = call("auth.uid", t.uuid(), { volatility: "stable" });
  expect(stable).toBeDefined();
  expect(codeOf(() => call("auth.uid", t.uuid(), { volatility: "sometimes" as never }))).toBe(
    "OKM1120",
  );
});

test("an expression passed as where is refused", async () => {
  const notes = table("notes", { id: t.integer().primaryKey(), n: t.integer() });
  const app = schema({ tables: [notes] });
  const db = await connect(undefined, { schema: app });
  await db.connected;
  let failed: unknown;
  try {
    const read: unknown = db.notes.find({ where: exprAnd([col<boolean>("r")]) as never });
    await (read as Promise<unknown>);
  } catch (error) {
    failed = error;
  }
  expect(failed).toBeInstanceOf(OkmError);
  if (failed instanceof OkmError) {
    expect(failed.code).toBe("OKM1120");
    expect(failed.message).toContain("an expression is not a where object");
  }
});

test("tenancy, extension, presets, and sortable close their options", () => {
  expect(codeOf(() => columnTenancy({ key: "orgId", type: "int" as never }))).toBe("OKM1120");
  expect(
    codeOf(() => columnTenancy({ key: "orgId", type: "integer", indxes: false } as never)),
  ).toBe("OKM1120");
  expect(codeOf(() => extension("citext", { version: 5 as never }))).toBe("OKM1120");
  expect(codeOf(() => enableRls({ schemas: ["public"], force: true } as never))).toBe("OKM1120");
  expect(codeOf(() => guardDdl({ block: Guard.drops, allow: ["migration"] }))).toBe("OKM1120");
  expect(codeOf(() => sortable(1 as never))).toBe("OKM1120");
});

test("sequence, views, composite, range, trigger, index, and rls close their options", () => {
  expect(codeOf(() => sequence({ extra: 1 } as never))).toBe("OKM1120");
  expect(codeOf(() => view("v", { extra: 1 } as never, () => ({}) as never))).toBe("OKM1120");
  expect(codeOf(() => materializedView("v", { extra: 1 } as never, () => ({}) as never))).toBe(
    "OKM1120",
  );
  expect(codeOf(() => composite("row", { n: t.integer() }, { extra: 1 } as never))).toBe("OKM1120");
  expect(codeOf(() => rangeType("span", { subtype: t.integer(), extra: 1 } as never))).toBe(
    "OKM1120",
  );
  expect(codeOf(() => trigger("t", { extra: 1 } as never))).toBe("OKM1120");
  expect(
    codeOf(() =>
      compositeTenancy({ key: ["orgId", "workspaceId"], type: "integer", indxes: false } as never),
    ),
  ).toBe("OKM1120");
  expect(codeOf(() => rlsTenancy({ key: "orgId", type: "integer", indxes: false } as never))).toBe(
    "OKM1120",
  );
  const expression = index(sql`lower(email)`);
  expect(codeOf(() => expression.unique({ extra: true } as never))).toBe("OKM1120");
  expect(codeOf(() => expression.using(1 as never))).toBe("OKM1120");
  expect(codeOf(() => expression.with(1 as never))).toBe("OKM1120");
});

test("the unique object key is the stored constraint name", () => {
  const logins = table(
    "logins",
    { email: t.text(), provider: t.text() },
    { unique: { login: ["email", "provider"] } },
  );
  const app = schema({ tables: [logins] });
  const unique = app.catalog.objects.find(
    (object) => object.kind === "constraint" && object.definition.constraintKind === "unique",
  );
  expect(unique?.kind === "constraint" ? unique.identity.name : "").toBe("login");
});
