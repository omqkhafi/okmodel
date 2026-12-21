/**
 * A database or role setting that changes how Postgres prints a value does not change what a read
 * returns (decision:pin-datestyle-iso-and-check-the-other-decode-settings).
 *
 * `DateStyle` is pinned as a startup key, so `'SQL, DMY'` and `'German'` read as on a default
 * database in every mode. `IntervalStyle` and `extra_float_digits` are checked, not pinned: OKM1806
 * when the schema has an interval or a real/double column, and a connection when it has none. A
 * `DateStyle` the URL sets is refused. Real PostgreSQL on postgres.js, node-postgres, and Bun.sql.
 */

import { expect } from "bun:test";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import {
  createIsolatedDatabase,
  openPostgres as openAdmin,
} from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";

const gate = await loadPostgresGate();

type Driver = "postgresjs" | "pg" | "bun";
const DRIVERS: readonly Driver[] = ["postgresjs", "pg", "bun"];

/** Every date and time type in every mode. March 4th reads the same as April 3rd in DMY. */
function timeSchema() {
  const columns: Record<string, unknown> = { id: t.integer().primaryKey() };
  for (const mode of ["iso", "date", "temporal"] as const) {
    columns[`d_${mode}`] = t.date({ mode } as never);
    columns[`ts_${mode}`] = t.timestamp({ mode } as never);
    columns[`tz_${mode}`] = t.timestamptz({ mode } as never);
  }
  return schema({ casing: "snake", tables: [table("moments", columns as never)] });
}

const floats = schema({
  casing: "snake",
  tables: [table("readings", { id: t.integer().primaryKey(), x: t.double() })],
});
const intervals = schema({
  casing: "snake",
  tables: [table("spans", { id: t.integer().primaryKey(), s: t.interval() })],
});
const plain = schema({
  casing: "snake",
  tables: [table("labels", { id: t.integer().primaryKey(), name: t.text() })],
});

function databaseOf(url: string): string {
  return new URL(url).pathname.slice(1);
}

/** Opens a client of `driver` on `url` with `app`. */
function connectDriver(driver: Driver, url: string, app: ReturnType<typeof timeSchema>) {
  if (driver === "postgresjs")
    return connectPostgres(openPostgres({ url, max: 1 }), { schema: app });
  if (driver === "pg") return connectPg(openPg({ url, max: 1 }), { schema: app });
  return connectBun(openBun({ url, max: 1 }), { schema: app });
}

/** A fresh database with the catalog of `app`, `seed` run on it, and `setting` applied to it. */
async function withDatabase<T>(
  app: ReturnType<typeof timeSchema>,
  seed: string | undefined,
  setting: string | undefined,
  run: (url: string) => Promise<T>,
): Promise<T> {
  const isolated = await createIsolatedDatabase();
  try {
    const admin = openAdmin(isolated.url);
    try {
      for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
      if (seed !== undefined) await admin.unsafe(seed);
      // A database setting reaches every session the driver opens from here on.
      if (setting !== undefined) {
        await admin.unsafe(`alter database "${databaseOf(isolated.url)}" set ${setting}`);
      }
    } finally {
      await admin.end({ timeout: 5 });
    }
    return await run(isolated.url);
  } finally {
    await isolated.close();
  }
}

/** Values with a JSON shape, so a `Date` and a Temporal value compare by what they print. */
function printed(value: unknown): unknown {
  if (value instanceof Date) return `Date ${value.toISOString()}`;
  if (value !== null && typeof value === "object")
    return `Temporal ${(value as { toString(): string }).toString()}`;
  return value;
}

const SEED = `insert into moments (id, d_iso, d_date, d_temporal, ts_iso, ts_date, ts_temporal, tz_iso, tz_date, tz_temporal) values (1,
  '2026-03-04', '2026-03-04', '2026-03-04',
  '2026-03-04 05:06:07.123456', '2026-03-04 05:06:07.123456', '2026-03-04 05:06:07.123456',
  '2026-03-04 05:06:07.123456+00', '2026-03-04 05:06:07.123456+00', '2026-03-04 05:06:07.123456+00')`;

async function readMoment(driver: Driver, url: string): Promise<Record<string, unknown>> {
  const db = connectDriver(driver, url, timeSchema()) as unknown as {
    connected: Promise<void>;
    close(): Promise<void>;
    moments: { one(options: object): Promise<Record<string, unknown>> };
  };
  try {
    await db.connected;
    const row = await db.moments.one({ where: { id: 1 } });
    return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, printed(value)]));
  } finally {
    await db.close();
  }
}

for (const driver of DRIVERS) {
  for (const style of ["SQL, DMY", "German", "Postgres, DMY"]) {
    postgresTest(
      gate,
      `${driver} reads date, timestamp, and timestamptz in every mode as on a default database with DateStyle '${style}'`,
      async () => {
        const app = timeSchema();
        const baseline = await withDatabase(app, SEED, undefined, (url) => readMoment(driver, url));
        expect(baseline["d_iso"]).toBe("2026-03-04");
        expect(baseline["ts_iso"]).toBe("2026-03-04T05:06:07.123456");
        expect(baseline["tz_iso"]).toBe("2026-03-04T05:06:07.123456Z");
        expect(baseline["d_date"]).toBe("Date 2026-03-04T00:00:00.000Z");
        const styled = await withDatabase(app, SEED, `DateStyle = '${style}'`, (url) =>
          readMoment(driver, url),
        );
        expect(styled).toEqual(baseline);
      },
      60_000,
    );
  }
}

postgresTest(
  gate,
  "postgres.js refuses a DateStyle that the URL sets, with OKM1806 naming the setting and the fix",
  async () => {
    await withDatabase(timeSchema(), undefined, undefined, async (url) => {
      const db = connectDriver("postgresjs", `${url}?DateStyle=German`, timeSchema());
      try {
        const error = await db.connected.then(
          () => undefined,
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(OkmError);
        const refused = error as OkmError;
        expect(refused.code).toBe("OKM1806");
        expect(refused.message).toContain("DateStyle");
        expect(refused.message).toContain("German");
        expect(refused.fix.summary).toContain("alter database <name> reset DateStyle");
        expect(refused.fix.summary).toContain("alter role <login> reset DateStyle");
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "node-postgres reads as on a default database when the URL options ask for DateStyle German",
  async () => {
    const app = timeSchema();
    const baseline = await withDatabase(app, SEED, undefined, (url) => readMoment("pg", url));
    // The startup key wins over `-c`, or the check refuses. Either way no read is wrong.
    await withDatabase(app, SEED, undefined, async (url) => {
      const options = encodeURIComponent("-c DateStyle=German");
      try {
        expect(await readMoment("pg", `${url}?options=${options}`)).toEqual(baseline);
      } catch (error) {
        expect((error as OkmError).code).toBe("OKM1806");
      }
    });
  },
  60_000,
);

const CASES = [
  {
    setting: "IntervalStyle = 'sql_standard'",
    name: "IntervalStyle",
    app: intervals,
    value: "sql_standard",
  },
  {
    setting: "IntervalStyle = 'postgres_verbose'",
    name: "IntervalStyle",
    app: intervals,
    value: "postgres_verbose",
  },
  { setting: "extra_float_digits = 0", name: "extra_float_digits", app: floats, value: "0" },
  { setting: "extra_float_digits = -3", name: "extra_float_digits", app: floats, value: "-3" },
] as const;

for (const driver of DRIVERS) {
  for (const found of CASES) {
    postgresTest(
      gate,
      `${driver} refuses ${found.setting} when the schema has a column it changes, and connects when it has none`,
      async () => {
        await withDatabase(found.app as never, undefined, found.setting, async (url) => {
          const refused = connectDriver(driver, url, found.app as never);
          try {
            const error = await refused.connected.then(
              () => undefined,
              (caught: unknown) => caught,
            );
            expect(error).toBeInstanceOf(OkmError);
            expect((error as OkmError).code).toBe("OKM1806");
            expect((error as OkmError).message).toContain(found.name);
            expect((error as OkmError).message).toContain(`'${found.value}'`);
            expect((error as OkmError).fix.summary).toContain(`reset ${found.name}`);
          } finally {
            await refused.close();
          }
          const accepted = connectDriver(driver, url, plain as never);
          try {
            await accepted.connected;
          } finally {
            await accepted.close();
          }
        });
      },
      60_000,
    );
  }
}

postgresTest(
  gate,
  "extra_float_digits 1 and 3 do not refuse a connection that has a double column",
  async () => {
    for (const setting of ["extra_float_digits = 1", "extra_float_digits = 3"]) {
      await withDatabase(floats as never, undefined, setting, async (url) => {
        const db = connectDriver("postgresjs", url, floats as never);
        try {
          await db.connected;
        } finally {
          await db.close();
        }
      });
    }
  },
  60_000,
);

postgresTest(
  gate,
  "node-postgres keeps the config searchPath when the URL carries its own options",
  async () => {
    await withDatabase(plain as never, undefined, undefined, async (url) => {
      const options = encodeURIComponent("-c work_mem=8MB");
      const pool = openPg({
        url: `${url}?options=${options}`,
        max: 1,
        searchPath: "pg_catalog, public",
      });
      try {
        const result = await pool.execute(
          "select current_setting('search_path'), current_setting('work_mem'), current_setting('DateStyle')",
        );
        expect(result.rows[0]).toEqual(["pg_catalog, public", "8MB", "ISO, MDY"]);
      } finally {
        await pool.close();
      }
    });
  },
  60_000,
);
