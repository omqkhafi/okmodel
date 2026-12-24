/**
 * A trigger calls its function in the function's own namespace, whatever namespace its table is in.
 *
 * Every program goes through the CLI: `generate`, `migrate apply`, `check`, `migrate verify`,
 * `pull`, and `check` on the pulled project, or `push` twice. An update then fires each trigger.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, withLoopProject, type LoopOptions } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Placement = { readonly table: string; readonly fn: string };

const IMPORTS = `import { fn, trigger, triggerType } from "okmodel/fn";
import { schema, sql, t, table } from "okmodel/pg";`;

const option = (namespace: string): string =>
  namespace === "public" ? "" : `namespace: "${namespace}",`;

/** One function, and one trigger that calls it on a table in each namespace of `tables`. */
function program(fnNamespace: string, tables: readonly string[]): string {
  const declared = tables.map(
    (namespace) =>
      `const notes_${namespace} = table("notes_${namespace}", { id: t.text().primaryKey(), title: t.text() }, { ${option(namespace)} });`,
  );
  const triggers = tables.map(
    (namespace) =>
      `trigger("tr_${namespace}", { on: notes_${namespace}, timing: "before", events: ["update"], level: "row", calls: touch })`,
  );
  return `${IMPORTS}

${declared.join("\n")}
const touch = fn("touch", {
  ${option(fnNamespace)}
  returns: triggerType,
  language: "plpgsql",
  body: sql\`begin new.title := 'touched'; return new; end\`,
  dependsOn: [${tables.map((namespace) => `notes_${namespace}`).join(", ")}],
});

export default schema({
  tables: [${tables.map((namespace) => `notes_${namespace}`).join(", ")}],
  functions: [touch],
  triggers: [${triggers.join(", ")}],
});
`;
}

async function withDatabase<T>(fn: (url: string) => Promise<T>): Promise<T> {
  const database = await createIsolatedDatabase();
  try {
    return await fn(database.url);
  } finally {
    await database.close();
  }
}

/** The schemas that hold a function called `name`. */
async function functionsNamed(url: string, name: string): Promise<readonly string[]> {
  const sql = openPostgres(url);
  try {
    const rows = await sql.unsafe<{ schema: string }[]>(
      `select n.nspname as schema from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where p.proname = '${name}' order by 1`,
    );
    return rows.map((row) => row.schema);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Inserts into each table, updates, and reads what the trigger wrote. */
async function fires(url: string, tables: readonly string[]): Promise<void> {
  const sql = openPostgres(url);
  try {
    for (const name of tables) {
      await sql.unsafe(`insert into ${name} (id, title) values ('1', 'new')`);
      await sql.unsafe(`update ${name} set title = 'other'`);
      const rows = await sql.unsafe<{ title: string }[]>(`select title from ${name}`);
      expect(rows[0]?.title).toBe("touched");
      await sql.unsafe(`delete from ${name}`);
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** The closed loop passes, the triggers fire, and `push` on an empty database settles. */
async function proves(
  source: string,
  tables: readonly string[],
  options: LoopOptions = {},
): Promise<Readonly<Record<string, string>>> {
  const pulled = await withDatabase(async (url) => {
    const outcome = await closedLoop(source, url, options);
    if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    expect(outcome.outputs["check on the pulled project"]).toContain("ok");
    await fires(url, tables);
    return outcome.pulled;
  });
  await withDatabase(async (url) => {
    await withLoopProject(
      url,
      source,
      async (project) => {
        const must = async (...argv: string[]): Promise<string> => {
          const ran = await project.run(...argv);
          if (ran.status !== 0) throw new Error(`${argv.join(" ")}\n${ran.out}`);
          return ran.out;
        };
        await must("push");
        await must("check");
        await fires(url, tables);
        expect(await must("push")).toContain("no changes");
      },
      options.config,
    );
  });
  return pulled;
}

const PLACEMENTS: readonly Placement[] = [
  { table: "public", fn: "public" },
  { table: "public", fn: "oke" },
  { table: "oke", fn: "public" },
  { table: "oke", fn: "oke" },
];

for (const placement of PLACEMENTS) {
  postgresTest(
    gate,
    `a table in ${placement.table} calls a function in ${placement.fn}`,
    async () => {
      const name = `${placement.table}.notes_${placement.table}`;
      const pulled = await proves(program(placement.fn, [placement.table]), [name]);
      const source = Object.values(pulled).join("\n");
      expect(source.includes(`namespace: "oke"`)).toBe(
        placement.table === "oke" || placement.fn === "oke",
      );
    },
    300_000,
  );
}

postgresTest(
  gate,
  "a catalog in a configured namespace calls its function there",
  async () => {
    await proves(program("public", ["public"]), ["oke.notes_public"], {
      config: `namespace: "oke"`,
    });
  },
  300_000,
);

postgresTest(
  gate,
  "one function in oke serves triggers on tables in public and in a third namespace",
  async () => {
    const pulled = await proves(program("oke", ["public", "ops"]), [
      "public.notes_public",
      "ops.notes_ops",
    ]);
    const functions =
      Object.values(pulled)
        .join("\n")
        .match(/fn\("touch", \{[^}]*/g) ?? [];
    expect(functions).toHaveLength(1);
    expect(functions[0]).toContain(`namespace: "oke"`);
  },
  300_000,
);

postgresTest(
  gate,
  "a function moves to another namespace than its table's and check still reads it",
  async () => {
    await withDatabase(async (url) => {
      await withLoopProject(url, program("public", ["public"]), async (project) => {
        const must = async (...argv: string[]): Promise<void> => {
          const ran = await project.run(...argv);
          if (ran.status !== 0) throw new Error(`${argv.join(" ")}\n${ran.out}`);
        };
        await must("generate", "init");
        await must("migrate", "apply");
        project.write(program("oke", ["public"]));
        await must("generate", "move", "--ack", "OKM1515=the function moves");
        await must("migrate", "apply");
        await must("check");
        await must("migrate", "verify");
      });
      await fires(url, ["public.notes_public"]);
    });
  },
  300_000,
);

postgresTest(
  gate,
  "push moves a function into a namespace and back out of it",
  async () => {
    await withDatabase(async (url) => {
      await withLoopProject(url, program("public", ["public"]), async (project) => {
        for (const namespace of ["public", "oke", "public"]) {
          project.write(program(namespace, ["public"]));
          for (const command of ["push", "check"]) {
            const ran = await project.run(command);
            if (ran.status !== 0) throw new Error(`${namespace} ${command}\n${ran.out}`);
          }
          expect((await project.run("push")).out).toContain("no changes");
          await fires(url, ["public.notes_public"]);
        }
      });
    });
  },
  300_000,
);

postgresTest(
  gate,
  "a function moved from oke to public takes one migration, and push settles",
  async () => {
    await withDatabase(async (url) => {
      await withLoopProject(url, program("oke", ["public"]), async (project) => {
        const must = async (...argv: string[]): Promise<string> => {
          const ran = await project.run(...argv);
          if (ran.status !== 0) throw new Error(`${argv.join(" ")}\n${ran.out}`);
          return ran.out;
        };
        await must("generate", "init");
        await must("migrate", "apply");
        project.write(program("public", ["public"]));
        await must("generate", "move", "--ack", "OKM1515=the function moves");
        await must("migrate", "apply");
        await must("check");
        await must("push");
        expect(await must("push")).toContain("no changes");
      });
      await fires(url, ["public.notes_public"]);
      expect(await functionsNamed(url, "touch")).toEqual(["public"]);
    });
  },
  300_000,
);

postgresTest(
  gate,
  "a function written by hand in another schema is reported and never dropped",
  async () => {
    await withDatabase(async (url) => {
      await withLoopProject(url, program("public", ["public"]), async (project) => {
        const must = async (...argv: string[]): Promise<string> => {
          const ran = await project.run(...argv);
          if (ran.status !== 0) throw new Error(`${argv.join(" ")}\n${ran.out}`);
          return ran.out;
        };
        await must("generate", "init");
        await must("migrate", "apply");
        const db = openPostgres(url);
        try {
          await db.unsafe("create schema other");
          await db.unsafe(
            "create function other.stamp() returns trigger language plpgsql as 'begin return new; end'",
          );
          await db.unsafe(
            "create trigger by_hand before insert on notes_public for each row execute function other.stamp()",
          );
        } finally {
          await db.end({ timeout: 5 });
        }
        const checked = await project.run("check");
        expect(checked.status).not.toBe(0);
        expect(checked.out).toContain("Trigger by_hand on notes_public calls other.stamp()");
        expect(checked.out).not.toContain("drop function");
        expect((await project.run("generate", "again")).out).not.toContain("stamp");
        expect(await functionsNamed(url, "stamp")).toEqual(["other"]);
        const preview = await must("push", "--dry-run");
        expect(preview).not.toContain("drop function");
        await must("push");
        expect(await functionsNamed(url, "stamp")).toEqual(["other"]);
        await must("check");
        expect(await must("push")).toContain("no changes");
      });
    });
  },
  300_000,
);

postgresTest(
  gate,
  "watch, archive, updatedAt, and series work on a table in a namespace",
  async () => {
    const source = `import { fn, trigger, triggerType } from "okmodel/fn";
import { schema, sql, t, table } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";
import { sequence } from "okmodel/seq";
import { archivable, timestamps } from "okmodel/traits";

const issueNo = sequence("issue_no");
const items = table("items", { id: t.text().primaryKey(), owner: t.text(), number: issueNo.column({ scope: ["owner"] }) }, {
  namespace: "oke",
  watch: watch(),
  traits: [timestamps({ enforce: "trigger" }), archivable()],
});
const keep = fn("keep", {
  namespace: "oke",
  returns: triggerType,
  language: "plpgsql",
  body: sql\`begin return new; end\`,
  dependsOn: [items],
});

export default schema({
  tables: [items],
  functions: [keep],
  triggers: [trigger("keep", { on: items, timing: "before", events: ["update"], level: "row", calls: keep })],
});
`;
    await withDatabase(async (url) => {
      const outcome = await closedLoop(source, url, { extra: [["push"]] });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      expect(outcome.outputs.push).toContain("no changes");
      const db = openPostgres(url);
      try {
        await db.unsafe("insert into oke.items (id, owner) values ('1', 'o')");
        await db.unsafe(`update oke.items set "updatedAt" = '2000-01-01' where id = '1'`);
        const [row] = await db.unsafe<{ number: string; fresh: boolean }[]>(
          `select number::text, "updatedAt" > now() - interval '1 minute' as fresh from oke.items`,
        );
        expect(row).toEqual({ number: "1", fresh: true });
      } finally {
        await db.end({ timeout: 5 });
      }
    });
  },
  300_000,
);
