/**
 * Column type changes that PostgreSQL makes without a rewrite.
 *
 * Each case is the evolution closed loop from `closed-loop.ts` with rows in
 * the table. The proof is `pg_relation_filenode`: the table and its unique
 * index keep their files. A change that does need a rewrite is the control,
 * and its filenode moves.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** `--allow CODE=control` for each code a rewriting change needs. */
function allow(...codes: string[]): string[] {
  return codes.flatMap((code) => ["--allow", `${code}=control`]);
}

function source(column: string): string {
  return `import { schema, table, t } from "okmodel/pg";

const u = table("u", { id: t.identity(), v: ${column}.unique() });

export default schema({ tables: [u] });
`;
}

const FILES = `pg_relation_filenode('u')::text as t, (select pg_relation_filenode(indexrelid)::text from pg_index where indrelid = 'u'::regclass and indisunique and not indisprimary) as i`;

type Result = {
  readonly keptTable: boolean;
  readonly keptIndex: boolean;
  readonly migration: string;
};

/**
 * Applies v1, seeds rows and records the file numbers, then v2, and compares.
 *
 * `generate` takes no `--allow`: a plan that keeps the unique key in place
 * has no data-dependent step. The control cases pass the reasons they need.
 */
async function change(
  from: string,
  to: string,
  values: readonly string[],
  generate: readonly string[] = [],
): Promise<Result> {
  const database = await createIsolatedDatabase();
  try {
    const outcome = await closedLoop(source(from), database.url, {
      evolve: {
        next: source(to),
        generate,
        seed: [
          `insert into u (v) values ${values.map((value) => `('${value}')`).join(", ")}`,
          `create schema qa_probe`,
          `create table qa_probe.files as select ${FILES}`,
        ],
      },
    });
    if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    const sql = openPostgres(database.url);
    try {
      const rows = await sql.unsafe<
        { kept_table: boolean; kept_index: boolean; n: string; duplicate_refused: boolean }[]
      >(
        `select (select t from qa_probe.files) = pg_relation_filenode('u')::text as kept_table,
                (select i from qa_probe.files) = (select pg_relation_filenode(indexrelid)::text from pg_index where indrelid = 'u'::regclass and indisunique and not indisprimary) as kept_index,
                (select count(*) from u)::text as n,
                true as duplicate_refused`,
      );
      expect(rows[0]?.n).toBe(String(values.length));
      // The unique index still enforces after the change.
      let refused = false;
      try {
        await sql.unsafe(`insert into u (v) values ('${values[0] ?? ""}')`);
      } catch (error) {
        refused = (error as { code?: string }).code === "23505";
      }
      expect(refused).toBe(true);
      return {
        keptTable: rows[0]?.kept_table === true,
        keptIndex: rows[0]?.kept_index === true,
        migration: outcome.outputs["evolve generate"] ?? "",
      };
    } finally {
      await sql.end({ timeout: 5 });
    }
  } finally {
    await database.close();
  }
}

postgresTest(
  gate,
  "widening t.varchar(255) to t.varchar(320) keeps the table file, the unique index, and the rows",
  async () => {
    const result = await change("t.varchar(255)", "t.varchar(320)", ["a@x", "b@x"]);
    expect(result).toMatchObject({ keptTable: true, keptIndex: true });
  },
  240_000,
);

postgresTest(
  gate,
  "changing t.varchar(255) to text keeps the table file and the unique index",
  async () => {
    const result = await change("t.varchar(255)", "t.text()", ["a@x", "b@x"]);
    expect(result).toMatchObject({ keptTable: true, keptIndex: true });
  },
  240_000,
);

postgresTest(
  gate,
  "raising numeric(10, 2) to numeric(14, 2) keeps the table file and the unique index",
  async () => {
    const result = await change("t.numeric(10, 2)", "t.numeric(14, 2)", ["1.50", "2.50"]);
    expect(result).toMatchObject({ keptTable: true, keptIndex: true });
  },
  240_000,
);

postgresTest(
  gate,
  "dropping the limit of numeric(10, 2) keeps the table file and the unique index",
  async () => {
    const result = await change("t.numeric(10, 2)", "t.numeric()", ["1.50", "2.50"]);
    expect(result).toMatchObject({ keptTable: true, keptIndex: true });
  },
  240_000,
);

postgresTest(
  gate,
  "raising timestamptz(3) to timestamptz(6) keeps the table file and the unique index",
  async () => {
    const result = await change(
      "t.timestamptz({ precision: 3 })",
      "t.timestamptz({ precision: 6 })",
      ["2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z"],
    );
    expect(result).toMatchObject({ keptTable: true, keptIndex: true });
  },
  240_000,
);

postgresTest(
  gate,
  "raising timestamp(3) to timestamp with no precision keeps the table file and the unique index",
  async () => {
    const result = await change("t.timestamp({ precision: 3 })", "t.timestamp()", [
      "2026-01-01T00:00:00",
      "2026-01-02T00:00:00",
    ]);
    expect(result).toMatchObject({ keptTable: true, keptIndex: true });
  },
  240_000,
);

postgresTest(
  gate,
  "raising time(3) to time(6) keeps the table file and the unique index",
  async () => {
    const result = await change("t.time({ precision: 3 })", "t.time({ precision: 6 })", [
      "01:00:00",
      "02:00:00",
    ]);
    expect(result).toMatchObject({ keptTable: true, keptIndex: true });
  },
  240_000,
);

postgresTest(
  gate,
  "lowering t.varchar(320) to t.varchar(255) rewrites the table, as a control",
  async () => {
    const result = await change(
      "t.varchar(320)",
      "t.varchar(255)",
      ["a@x", "b@x"],
      allow("OKM1527", "OKM1528"),
    );
    expect(result.keptTable).toBe(false);
  },
  240_000,
);

postgresTest(
  gate,
  "changing the scale of numeric(10, 2) to numeric(10, 3) rewrites the table, as a control",
  async () => {
    const result = await change(
      "t.numeric(10, 2)",
      "t.numeric(10, 3)",
      ["1.50", "2.50"],
      allow("OKM1524", "OKM1528"),
    );
    expect(result.keptTable).toBe(false);
  },
  240_000,
);

postgresTest(
  gate,
  "changing text to t.varchar(100) rewrites the table, as a control",
  async () => {
    const result = await change(
      "t.text()",
      "t.varchar(100)",
      ["a@x", "b@x"],
      allow("OKM1524", "OKM1528"),
    );
    expect(result.keptTable).toBe(false);
  },
  240_000,
);

/**
 * A column the builders cannot declare: `t.interval()` takes a field qualifier, not a precision,
 * and there is no bit-string builder. It is a custom column spelled the way the catalog spells the type.
 */
const custom = (sqlType: string): string =>
  `t.custom<string>({ sqlType: ${JSON.stringify(sqlType)}, encode: (value) => value, decode: (wire) => wire })`;

const INTERVALS = ["1 day", "2 days"];

postgresTest(
  gate,
  "raising interval(2) to interval(4) keeps the table file and the unique index",
  async () => {
    const result = await change(custom("interval(2)"), custom("interval(4)"), INTERVALS);
    expect(result).toMatchObject({ keptTable: true, keptIndex: true });
  },
  240_000,
);

postgresTest(
  gate,
  "removing the precision of interval(2) keeps the table file and the unique index",
  async () => {
    const result = await change(custom("interval(2)"), custom("interval"), INTERVALS);
    expect(result).toMatchObject({ keptTable: true, keptIndex: true });
  },
  240_000,
);

postgresTest(
  gate,
  "lowering interval(4) to interval(2) rewrites the table, as a control",
  async () => {
    const result = await change(
      custom("interval(4)"),
      custom("interval(2)"),
      INTERVALS,
      allow("OKM1524", "OKM1528"),
    );
    expect(result.keptTable).toBe(false);
  },
  240_000,
);

postgresTest(
  gate,
  "raising timetz(2) to timetz(4) keeps the table file and the unique index",
  async () => {
    const result = await change("t.timetz({ precision: 2 })", "t.timetz({ precision: 4 })", [
      "10:00:00+00",
      "11:00:00+00",
    ]);
    expect(result).toMatchObject({ keptTable: true, keptIndex: true });
  },
  240_000,
);

postgresTest(
  gate,
  "lowering timetz(4) to timetz(2) rewrites the table, as a control",
  async () => {
    const result = await change(
      "t.timetz({ precision: 4 })",
      "t.timetz({ precision: 2 })",
      ["10:00:00+00", "11:00:00+00"],
      allow("OKM1524", "OKM1528"),
    );
    expect(result.keptTable).toBe(false);
  },
  240_000,
);

postgresTest(
  gate,
  "widening varbit(8) to varbit(16) keeps the table file and the unique index",
  async () => {
    const result = await change(custom("bit varying(8)"), custom("bit varying(16)"), [
      "1010",
      "00001111",
    ]);
    expect(result).toMatchObject({ keptTable: true, keptIndex: true });
  },
  240_000,
);

postgresTest(
  gate,
  "narrowing varbit(16) to varbit(8) rewrites the table, as a control",
  async () => {
    const result = await change(
      custom("bit varying(16)"),
      custom("bit varying(8)"),
      ["1010", "00001111"],
      allow("OKM1524", "OKM1528"),
    );
    expect(result.keptTable).toBe(false);
  },
  240_000,
);
