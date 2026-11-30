/**
 * Which column type changes keep the table's storage, one test for each type and direction.
 *
 * `typeChangeKeepsStorage` lists the changes the planner leaves a dependent index and constraint in
 * place for. A change belongs on the list only when `ALTER COLUMN ... TYPE` keeps the table and its
 * index files (`pg_relation_filenode`) and no stored value changes. Every case here measures that on the
 * connected server, then asserts that the list says the same. A change that rewrites, or rewrites
 * values, is off the list and keeps its `-- weight: rewrite`.
 */

import { expect } from "bun:test";

import { typeChangeKeepsStorage } from "../src/dialects/pg/type-change.js";
import { CASES } from "./type-change-cases.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const gate = await loadPostgresGate();

type Measured = {
  readonly keptTable: boolean;
  readonly keptIndex: boolean;
  readonly sameValues: boolean;
  /** The server's refusal, when it does not accept the change at all. */
  readonly refused?: string;
};

/** Changes the type of one column that has a unique index, and compares the files and the values. */
async function measure(from: string, to: string, values: readonly string[]): Promise<Measured> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    await sql.unsafe(`create table u (id integer primary key, v ${from} not null)`);
    await sql.unsafe(`create unique index u_v on u (v)`);
    await sql.unsafe(
      `insert into u (id, v) values ${values.map((value, index) => `(${String(index + 1)}, ${value})`).join(", ")}`,
    );
    const files = `select pg_relation_filenode('u')::text as t, pg_relation_filenode('u_v')::text as i, (select string_agg(v::text, ',' order by id) from u) as v`;
    const before = (await sql.unsafe<{ t: string; i: string; v: string }[]>(files))[0];
    try {
      await sql.unsafe(`alter table u alter column v type ${to}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { keptTable: false, keptIndex: false, sameValues: false, refused: message };
    }
    const after = (await sql.unsafe<{ t: string; i: string; v: string }[]>(files))[0];
    if (before === undefined || after === undefined) throw new Error("no row");
    return {
      keptTable: before.t === after.t,
      keptIndex: before.i === after.i,
      sameValues: before.v === after.v,
    };
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

for (const item of CASES) {
  postgresTest(
    gate,
    `${item.type} ${item.direction}: ${item.from} to ${item.to}`,
    async () => {
      const result = await measure(item.from, item.to, item.values);
      const keeps = result.keptTable && result.keptIndex && result.sameValues;
      console.log(
        `type-change ${item.type} ${item.direction} ${item.from} -> ${item.to}: table kept ${String(result.keptTable)}, index kept ${String(result.keptIndex)}, values same ${String(result.sameValues)}${result.refused === undefined ? "" : `, refused (${result.refused})`}, listed ${String(typeChangeKeepsStorage(item.from, item.to))}`,
      );
      expect(typeChangeKeepsStorage(item.from, item.to)).toBe(keeps);
    },
    120_000,
  );
}
