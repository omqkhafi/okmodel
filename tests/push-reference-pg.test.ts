/**
 * `okm push` inserts the declared `reference` rows, with the rules `okm migrate apply` uses: a row
 * whose key is missing is inserted, a stored row is never overwritten, nothing is deleted.
 *
 * Before this, push created the table, said "ok", and left it empty, so an insert with a foreign
 * key to it failed.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** `statuses` with the rows given, and `tickets` with a foreign key to it. */
function program(rows: string, extra = ""): string {
  return `import { schema, table, t } from "okmodel/pg";

const statuses = table(
  "statuses",
  { code: t.text().primaryKey(), label: t.text() },
  { requiredRows: { key: "code", rows: [${rows}] } },
);
const tickets = table("tickets", { id: t.identity(), statusCode: t.text().references("statuses") });
${extra}
export default schema({ tables: [statuses, tickets] });
`;
}

const OPEN = `{ code: "open", label: "Open" }`;
const DONE = `{ code: "done", label: "Done" }`;

async function rows(url: string, text: string): Promise<unknown[]> {
  const sql = openPostgres(url);
  try {
    return await sql.unsafe(text);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "push inserts the reference rows, and a foreign key to the table then finds them",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, program(`${OPEN}, ${DONE}`), async (project) => {
        const pushed = await project.run("push");
        expect(pushed.status, pushed.out).toBe(0);
        expect(await rows(database.url, `select code, label from statuses order by code`)).toEqual([
          { code: "done", label: "Done" },
          { code: "open", label: "Open" },
        ]);
        await rows(
          database.url,
          `insert into tickets (id, "statusCode") overriding system value values (1, 'open')`,
        );
        const checked = await project.run("check");
        expect(checked.status, checked.out).toBe(0);
      });
    } finally {
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "push inserts only the missing rows and never overwrites a stored one",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, program(OPEN), async (project) => {
        expect((await project.run("push")).status).toBe(0);
        await rows(
          database.url,
          `update statuses set label = 'Opened by hand' where code = 'open'`,
        );
        project.write(program(`{ code: "open", label: "Changed in the schema" }, ${DONE}`));
        const again = await project.run("push");
        expect(again.status, again.out).toBe(0);
        expect(await rows(database.url, `select code, label from statuses order by code`)).toEqual([
          { code: "done", label: "Done" },
          { code: "open", label: "Opened by hand" },
        ]);
      });
    } finally {
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "push inserts a row removed by hand and deletes none that left the list",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, program(`${OPEN}, ${DONE}`), async (project) => {
        expect((await project.run("push")).status).toBe(0);
        await rows(database.url, `delete from statuses where code = 'done'`);
        // Nothing in the plan changed: the table has no DDL to apply, and the row still comes back.
        const again = await project.run("push");
        expect(again.status, again.out).toBe(0);
        expect(await rows(database.url, `select code from statuses order by code`)).toEqual([
          { code: "done" },
          { code: "open" },
        ]);
        project.write(program(OPEN));
        expect((await project.run("push")).status).toBe(0);
        expect(await rows(database.url, `select code from statuses order by code`)).toEqual([
          { code: "done" },
          { code: "open" },
        ]);
      });
    } finally {
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "push inserts the rows of a composite key",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const source = `import { schema, table, t } from "okmodel/pg";

const codes = table(
  "codes",
  { kind: t.text(), code: t.text(), label: t.text() },
  {
    primaryKey: ["kind", "code"],
    requiredRows: {
      key: ["kind", "code"],
      rows: [
        { kind: "status", code: "open", label: "Open" },
        { kind: "priority", code: "open", label: "Unassigned" },
      ],
    },
  },
);

export default schema({ tables: [codes] });
`;
      await withLoopProject(database.url, source, async (project) => {
        const pushed = await project.run("push");
        expect(pushed.status, pushed.out).toBe(0);
        expect(
          await rows(database.url, `select kind, code, label from codes order by kind`),
        ).toEqual([
          { kind: "priority", code: "open", label: "Unassigned" },
          { kind: "status", code: "open", label: "Open" },
        ]);
      });
    } finally {
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "push and apply store the same rows",
  async () => {
    const pushed = await createIsolatedDatabase();
    const applied = await createIsolatedDatabase();
    try {
      const source = program(`${OPEN}, ${DONE}`);
      await withLoopProject(pushed.url, source, async (project) => {
        expect((await project.run("push")).status).toBe(0);
      });
      await withLoopProject(applied.url, source, async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("migrate", "apply")).status).toBe(0);
      });
      const select = `select code, label from statuses order by code`;
      expect(await rows(pushed.url, select)).toEqual(await rows(applied.url, select));
    } finally {
      await pushed.close();
      await applied.close();
    }
  },
  120_000,
);
