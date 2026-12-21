/**
 * Which statements get a stored-rows count, what the count prints, and what it never reads.
 *
 * A fake connection answers each statement by its text, so no database is needed.
 * `tests/stored-rows-pg.test.ts` runs the same flow on Postgres.
 */

import { expect, test } from "bun:test";

import type { Query } from "../src/tooling/migrate/data-probe.js";
import {
  KEY_LIMIT,
  probeRowViolationsOn,
  refuseRowViolations,
  rowViolationError,
  type ProbeStep,
} from "../src/tooling/migrate/row-violations.js";

type Answers = {
  readonly count?: string;
  readonly keys?: readonly (readonly string[])[];
  readonly primaryKey?: readonly string[];
  readonly definition?: string;
  readonly missing?: readonly string[];
  readonly timeout?: boolean;
};

function fake(answers: Answers = {}): { readonly query: Query; readonly seen: string[] } {
  const seen: string[] = [];
  const query: Query = async (text, params) => {
    seen.push(text.replace(/\s+/g, " ").trim());
    if (text.includes("to_regclass($1)::text")) {
      const name = params?.[0] ?? "";
      return (answers.missing ?? []).some((table) => name.includes(table)) ? [[null]] : [[name]];
    }
    if (text.includes("from pg_index")) return (answers.primaryKey ?? []).map((name) => [name]);
    if (text.includes("pg_get_constraintdef")) {
      return answers.definition === undefined ? [] : [[answers.definition]];
    }
    if (text.includes("select count(*)::text from (select 1")) {
      if (answers.timeout === true) throw Object.assign(new Error("timeout"), { code: "57014" });
      return [[answers.count ?? "0"]];
    }
    if (text.includes("okm_c")) return (answers.keys ?? []).map((row) => [...row]);
    return [];
  };
  return { query, seen };
}

const step = (sql: string): ProbeStep => ({ sql, action: "ddl" });

const ADD_FK =
  'alter table "public"."orders" add constraint "orders_customerId_fkey" foreign key ("customerId") references "public"."customers" ("id")';
const ADD_FK_NOT_VALID = `${ADD_FK} not valid`;
const VALIDATE_FK = 'alter table "public"."orders" validate constraint "orders_customerId_fkey"';

test("a foreign key counts rows with no parent and lists each key with its row count", async () => {
  const { query, seen } = fake({
    count: "3",
    keys: [
      ["41", "2"],
      ["42", "1"],
    ],
  });
  const [found] = await probeRowViolationsOn(query, "public", [step(ADD_FK)]);
  expect(found?.code).toBe("OKM1532");
  expect(found?.failing).toBe(true);
  expect(found?.text).toBe(
    "3 rows in orders point at no customers row: customerId=41 (2 rows), customerId=42 (1 row)",
  );
  // The read is read-only and bounded, and it selects the foreign key's own columns.
  expect(seen[0]).toBe("begin read only");
  expect(seen[1]).toContain("statement_timeout");
  const keys = seen.find((text) => text.includes("group by"));
  expect(keys).toContain('okm_c."customerId"::text, count(*)::text');
  expect(keys).toContain("limit 21");
  expect(seen.at(-1)).toBe("commit");
});

test("one orphan reads as one row, and a composite key shows every column", async () => {
  const one = fake({ count: "1", keys: [["41", "1"]] });
  const [single] = await probeRowViolationsOn(one.query, "public", [step(ADD_FK)]);
  expect(single?.text).toBe("1 row in orders points at no customers row: customerId=41 (1 row)");

  const composite = fake({ count: "2", keys: [["7", "9", "2"]] });
  const [pair] = await probeRowViolationsOn(composite.query, "public", [
    step(
      'alter table "public"."orders" add constraint "o_fk" foreign key ("tenantId", "customerId") references "public"."customers" ("tenantId", "id")',
    ),
  ]);
  expect(pair?.text).toContain("(tenantId=7, customerId=9) (2 rows)");
});

test("a key list stops at the limit and says more exist", async () => {
  const keys = Array.from({ length: KEY_LIMIT + 1 }, (_, index) => [String(index), "1"]);
  const { query } = fake({ count: String(KEY_LIMIT + 1), keys });
  const [found] = await probeRowViolationsOn(query, "public", [step(ADD_FK)]);
  expect(found?.keys).toHaveLength(KEY_LIMIT);
  expect(found?.more).toBe(true);
  expect(found?.text).toContain(", and more keys not listed");
});

test("a count past the bound is `10,000 or more`, and no orphan is a count of zero", async () => {
  const big = fake({ count: "10001", keys: [["1", "5"]] });
  const [least] = await probeRowViolationsOn(big.query, "public", [step(ADD_FK)]);
  expect(least?.text).toContain("10,000 or more rows in orders point at no customers row");
  expect(least?.failing).toBe(true);

  const [none] = await probeRowViolationsOn(fake().query, "public", [step(ADD_FK)]);
  expect(none?.text).toBe("0 rows in orders point at no customers row");
  expect(none?.failing).toBe(false);
});

test("a count that times out is unknown and does not stop apply", async () => {
  const { query } = fake({ timeout: true });
  const [found] = await probeRowViolationsOn(query, "public", [step(ADD_FK)]);
  expect(found?.count).toEqual({ kind: "unknown" });
  expect(found?.failing).toBe(false);
  expect(found?.text).toBe(
    "I could not count rows in orders that point at no customers row in 2 s",
  );
  await refuseRowViolations(query, "public", [step(ADD_FK)]);
});

test("a check lists the primary key of each failing row and never another column", async () => {
  const { query, seen } = fake({ count: "2", primaryKey: ["id"], keys: [["7"], ["9"]] });
  const [found] = await probeRowViolationsOn(query, "public", [
    step(
      'alter table "public"."tasks" add constraint "tasks_n_check" check ((n >= 0 and title <> \'(x)\'))',
    ),
  ]);
  expect(found?.code).toBe("OKM1531");
  expect(found?.text).toBe('2 rows in tasks fail check "tasks_n_check": id=7, id=9');
  const keys = seen.find((text) => text.includes("okm_c") && text.includes("order by"));
  expect(keys).toContain('select okm_c."id"::text from');
  expect(keys).toContain("where not ((n >= 0 and title <> '(x)'))");
  expect(keys).not.toContain("title::text");
});

test("a table with no primary key reports the count alone", async () => {
  const { query } = fake({ count: "4" });
  const [found] = await probeRowViolationsOn(query, "public", [
    step('alter table "public"."tasks" add constraint "c" check ((n >= 0))'),
  ]);
  expect(found?.text).toBe('4 rows in tasks fail check "c"');
});

test("a VALIDATE reads the constraint added NOT VALID earlier in the same migration", async () => {
  const { query } = fake({ count: "1", keys: [["41", "1"]] });
  const found = await probeRowViolationsOn(query, "public", [
    step(ADD_FK_NOT_VALID),
    step(VALIDATE_FK),
  ]);
  // The add is not validated, so only the validate step is counted.
  expect(found.map((item) => item.step)).toEqual([2]);
});

test("a VALIDATE of a constraint an earlier migration added is read from the database", async () => {
  const { query, seen } = fake({
    count: "2",
    keys: [["41", "2"]],
    definition: 'FOREIGN KEY ("customerId") REFERENCES customers(id) NOT VALID',
  });
  const [found] = await probeRowViolationsOn(query, "public", [step(VALIDATE_FK)]);
  expect(found?.text).toContain("2 rows in orders point at no customers row");
  expect(seen.some((text) => text.includes("not convalidated"))).toBe(true);
});

test("statements that cannot fail on stored rows are not counted", async () => {
  const cases: readonly (readonly ProbeStep[])[] = [
    // The planner's own NOT NULL floor: OKM1525 counts it.
    [
      step('alter table "t" add constraint "t_x_notnull" check ("x" is not null) not valid'),
      step('alter table "t" validate constraint "t_x_notnull"'),
    ],
    // MATCH FULL and temporal keys fail on rows this count does not model.
    [step(`${ADD_FK} match full`)],
    // An earlier step writes the table, so the stored rows are not the ones that get validated.
    [step('update "public"."orders" set "customerId" = null'), step(ADD_FK)],
    [
      { sql: 'update "public"."orders" set x = $1', action: "backfill" as const },
      step(ADD_FK_NOT_VALID),
      step(VALIDATE_FK),
    ],
    // NOT VALID alone validates nothing.
    [step(ADD_FK_NOT_VALID)],
    [step('alter table "public"."orders" add column "x" integer')],
  ];
  for (const steps of cases) {
    const { query, seen } = fake({ count: "5" });
    expect(await probeRowViolationsOn(query, "public", steps)).toEqual([]);
    expect(seen.some((text) => text.includes("count(*)"))).toBe(false);
  }
});

test("a table the target does not have yet is skipped", async () => {
  const { query } = fake({ count: "5", missing: ["customers"] });
  expect(await probeRowViolationsOn(query, "public", [step(ADD_FK)])).toEqual([]);
});

test("apply refuses with every constraint, every key, and `Nothing was changed.`", async () => {
  const { query } = fake({
    count: "3",
    keys: [
      ["41", "2"],
      ["42", "1"],
    ],
  });
  const error = await refuseRowViolations(query, "public", [step(ADD_FK)]).catch(
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).toContain("Stored rows would fail this constraint.");
  expect(message).toContain('foreign key "orders_customerId_fkey" on orders: 3 rows in orders');
  expect(message).toContain("customerId=41 (2 rows), customerId=42 (1 row)");
  expect(message).toContain("Nothing was changed.");
  expect((error as { code?: string }).code).toBe("OKM1560");
});

test("generate's refusal names the acknowledgement for each code", async () => {
  const { query } = fake({ count: "1", keys: [["41", "1"]], primaryKey: ["id"] });
  const found = await probeRowViolationsOn(query, "public", [
    step(ADD_FK),
    step('alter table "public"."orders" add constraint "c" check ((n >= 0))'),
  ]);
  const error = rowViolationError(found, "generate");
  expect(error.message).toContain("Nothing was written.");
  expect(error.message).toContain("these constraints");
  expect(error.fix?.summary).toContain('--ack OKM1532="<reason>" --ack OKM1531="<reason>"');
});

test("--fill names the migration, not the rows, when the column does not become required", async () => {
  const { decideFills } = await import("../src/tooling/migrate/data-questions.js");
  const { schema, table, t } = await import("../src/dialects/pg/index.js");
  const orders = table("orders", { id: t.integer().primaryKey(), region: t.text().nullable() });
  const catalog = schema({ tables: [orders] }).catalog;
  const error = await decideFills({
    before: catalog,
    after: catalog,
    schema: "public",
    mode: "generate",
    terminal: false,
    fillFlags: ["orders.region=0"],
  }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  expect((error as { code?: string }).code).toBe("invalid");
  expect((error as Error).message).toBe(
    "--fill orders.region is not a column that becomes required: this migration does not make orders.region required.",
  );
});
