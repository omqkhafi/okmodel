/**
 * A foreign key with a name of its own survives a pull, and `okm check` on the pulled project is ok.
 *
 * A key named `notes_owner` came back with a rename drift: `alter table ... rename constraint
 * notes_owner to notes_owner_id_fkey`. Each test seeds a database with SQL, pulls it, and checks.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withPulledProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const BASE = `
  create table owners (id integer primary key, org integer not null, unique (org, id));
  create table notes (id integer primary key, owner_id integer, org integer);
`;

/** Pulls the seeded database and returns the pulled files. */
async function pulled(constraint: string): Promise<Record<string, string>> {
  const database = await createIsolatedDatabase();
  const client = openPostgres(database.url);
  try {
    await client.unsafe(`${BASE} ${constraint}`);
    return await withPulledProject(database.url, async (project) => {
      expect(project.pull.status, project.pull.out).toBe(0);
      const check = await project.run(["check"]);
      expect(check.status, check.out).toBe(0);
      const baseline = await project.run(["generate", "init"]);
      expect(baseline.status, baseline.out).toBe(0);
      const adopted = await project.run(["migrate", "baseline"]);
      expect(adopted.status, adopted.out).toBe(0);
      return { ...project.pull.files };
    });
  } finally {
    await client.end({ timeout: 5 });
    await database.close();
  }
}

postgresTest(
  gate,
  "a named foreign key on one column is pulled and checks ok",
  async () => {
    await pulled(
      "alter table notes add constraint notes_owner foreign key (owner_id) references owners (id);",
    );
  },
  180_000,
);

postgresTest(
  gate,
  "a named foreign key on several columns is pulled and checks ok",
  async () => {
    await pulled(
      "alter table notes add constraint notes_owner foreign key (org, owner_id) references owners (org, id);",
    );
  },
  180_000,
);

postgresTest(
  gate,
  "a named foreign key with on delete cascade is pulled and checks ok",
  async () => {
    await pulled(
      "alter table notes add constraint notes_owner foreign key (owner_id) references owners (id) on delete cascade;",
    );
  },
  180_000,
);

postgresTest(
  gate,
  "a named foreign key with on delete set null and on update restrict is pulled and checks ok",
  async () => {
    await pulled(
      "alter table notes add constraint notes_owner foreign key (owner_id) references owners (id) on delete set null on update restrict;",
    );
  },
  180_000,
);

postgresTest(
  gate,
  "a foreign key that has the default name is pulled and checks ok",
  async () => {
    await pulled("alter table notes add foreign key (owner_id) references owners (id);");
  },
  180_000,
);
