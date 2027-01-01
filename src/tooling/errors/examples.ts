/**
 * Offline bad/fixed pairs for error pages.
 *
 * A pair runs without a server. Codes that need Postgres are listed in
 * {@link NEEDS_DATABASE}.
 */

import { LostCommit } from "../../runtime/tx-outcome.js";
import { markSent } from "../../runtime/tx.js";
import { Lock } from "../../runtime/pg/lock.js";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { DriverError, outcomeUnknown } from "../../adapters/error.js";
import { assertBunFloor } from "../../adapters/pg/bun-floor.js";
import { loadPgvector } from "../../adapters/pg/pglite-pgvector.js";
import {
  catalog as buildCatalog,
  parseCatalog,
  serializeCatalog,
} from "../../contracts/catalog/document.js";
import type { Catalog, ColumnObject } from "../../contracts/catalog/types.js";
import type { DriverPool, TransactionOutcome } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import {
  column as catalogColumn,
  staticNamespace,
  table as catalogTable,
} from "../../contracts/internal.js";
import { decodeBigintNumber } from "../../dialects/pg/integer.js";
import { mapPostgresError } from "../../dialects/pg/errors.js";
import { readOnlyReprint } from "../../dialects/pg/introspect.js";
import { assertIndexRules } from "../migrate/index-rules.js";
import { assertContractGate, assertFleetHead } from "../migrate/fleet-config.js";
import type { StoredMigration } from "../migrate/files.js";
import { schemaDeclarations } from "../../dialects/pg/declarations.js";
import { enumColumn } from "../../dialects/pg/enum.js";
import { range } from "../../dialects/pg/expr/index.js";
import { extension } from "../../dialects/pg/ext/index.js";
import { pgvector } from "../../dialects/pg/ext/pgvector.js";
import { refuseHnswMemory } from "../migrate/extensions.js";
import { eventTriggerType, fn, trigger, triggerType } from "../../dialects/pg/fn/index.js";
import "../../dialects/pg/event/index.js";
import {
  fragment,
  ident,
  index,
  inList,
  many,
  one,
  or,
  raw,
  schema,
  sql as sqlText,
  table,
  t,
  trusted,
} from "../../dialects/pg/index.js";
import type { AnyTable } from "../../dialects/pg/table.js";
import { materializedView, view } from "../../dialects/pg/view/index.js";
import { connect } from "../../runtime/pg/postgresjs.js";
import { warnings } from "../../runtime/warnings/index.js";
import { archivable, timestamps, trait } from "../../runtime/traits/index.js";
import { columnTenancy, global, rlsTenancy } from "../../runtime/tenancy/index.js";
import { validators } from "../../runtime/validate/boundary.js";
import { v } from "../../runtime/validate/rules.js";
import { assertParamCount, PG_PARAM_LIMIT } from "../../runtime/param-limit.js";
import { sessionSettings } from "../../runtime/session/index.js";
import { bindSessionRoles } from "../../runtime/session/role.js";
import { resetRoleResolver } from "../../runtime/session/role-slot.js";
import "../../dialects/pg/policy.js";
import { assertObserveKeys } from "../../runtime/observe-keys.js";
import { assertSupported } from "../capabilities/check.js";
import type { Registry } from "../capabilities/types.js";
import { primaryKeyColumns } from "../migrate/backfill.js";
import { allowFindings } from "../migrate/allows.js";
import type { MigrateConfig } from "../migrate/config.js";
import {
  buildReport,
  poolerFinding,
  PRODUCTION_FAILED_CODE,
  timeoutFindings,
} from "../migrate/doctor-production.js";
import { detectPooler } from "../migrate/pooler.js";
import { lintCatalog, lintPlan, type Finding } from "../migrate/lint.js";
import { refuseGeneratedProbe } from "../migrate/data-probe.js";
import { parsePlan, planMigration } from "../migrate/plan.js";
import { postgresDialect } from "../migrate/postgres-dialect.js";
import {
  assertDirectConnection,
  assertTargetAlias,
  assertTargetPolicy,
  listTargets,
  selectTarget,
} from "../migrate/policy.js";
import { checkProject } from "../migrate/project.js";
import { parseReplace } from "../migrate/values.js";
import { reprintHits } from "../migrate/reprint.js";
import { refuseAmbiguousConfigs } from "../migrate/discover.js";
import { agentPath, shippedSkill } from "../agents/files.js";
import { refuseChanged, refuseConsent, refuseContent, refuseDrift } from "../agents/guards.js";
import { findBlock } from "../agents/markers.js";
import { withAgentsRecord } from "../agents/record.js";
import {
  refuseDifferentDriver,
  refuseMissingDecision,
  refusePlanHash,
  refuseSharedMigrations,
  refuseTenancy,
  refuseUnsupported,
  refuseUserModified,
  refuseWorkspaceChoice,
} from "../init/guards.js";
import { ONCE } from "../migrate/lock-wait.js";
import { checkScratch } from "../migrate/scratch-check.js";
import { resumeCommittedStep, stepSqlHash } from "../migrate/step-engine.js";
import type { CommittedStep, StepEngine, StepJournal } from "../migrate/step-engine.js";
import type { PageExample } from "./page.js";
import { assertSignature, staleLockCodes } from "../describe/lock.js";
import { discoverRawCalls } from "../describe/scan.js";
import { unmanagedComments } from "../migrate/drift.js";
import { schemaAdvice } from "../migrate/schema-rules.js";
import { sequence } from "../../dialects/pg/seq/index.js";
import { attachRoles } from "../../dialects/pg/role/index.js";
import { alterSequence, assertSeries } from "../../dialects/pg/seq/engine.js";
import { sequenceFindings } from "../migrate/series-doctor.js";
import { testingObjectConflict } from "../testing/conflict.js";
import { refuseDataLoss } from "../migrate/data-loss.js";
import { refuseUnprovenMoves } from "../migrate/namesakes.js";
import { ledgerRequiredColumns, refuseForeignLedger } from "../migrate/ledger.js";
import { refuseUnpulledDrops } from "../migrate/unpulled.js";
import { parseCli } from "../cli/parse.js";
import { normalizeRoles } from "../../dialects/pg/role/config.js";
import { generateRoles } from "../migrate/roles-cmd.js";

import { partition } from "../../dialects/pg/partition.js";

/** The shape of `validators(app)` the examples read. */
type Shapes = Record<
  "notes" | "tasks",
  {
    insert: {
      validate(body: unknown): Promise<unknown>;
      jsonSchema(target: string): unknown;
    };
  }
>;
/** Codes whose producer reads a live server. */
export const NEEDS_DATABASE = [
  "OKM1520",
  "OKM1521",
  "OKM1522",
  "OKM1707",
  "OKM1708",
  "OKM1710",
  "OKM1711",
  "OKM1712",
  "OKM1713",
  "OKM1714",
  "OKM1801",
  "OKM1802",
  "OKM1803",
  "OKM1804",
  "OKM1806",
  "OKM1807",
  "OKM1808",
  "OKM1826",
  "OKM1811",
  "OKM1814",
  "OKM1821",
  "OKM1825",
  "OKM1547",
  "OKM1548",
  "OKM1549",
  "OKM1841",
  "OKM1842",
  "OKM1843",
  "OKM1844",
  "OKM1846",
  "OKM1847",
  "OKM1849",
  "OKM1851",
  "OKM1855",
  "OKM1856",
  "OKM1857",
  "OKM1858",
  "OKM1554",
  "OKM1555",
  "OKM1560",
  "OKM1901",
  "OKM1911",
  "OKM1913",
  "OKM1914",
  "OKM1915",
  "OKM1923",
  "OKM1926",
  "OKM2209",
  "OKM2210",
  "OKM1934",
  "OKM1935",
  "OKM1937",
  "OKM1943",
  "OKM1945",
  "OKM2131",
  "OKM1940",
  "OKM1951",
  "OKM1952",
  "OKM1954",
  "OKM1955",
  "OKM1956",
  "OKM1957",
  "OKM2212",
] as const;

/** One offline pair. `bad` and `fixed` are the source the page prints. */
type OfflineExample = {
  readonly bad: string;
  readonly fixed: string;
  readonly check: () => Promise<void> | void;
};

const pairs = new Map<string, OfflineExample>();

/**
 * Example the page generator writes for `code`.
 *
 * @param code - Spec code
 * @returns The pair, the database sentence, or `undefined` when the code is not thrown
 */
export function pageExample(code: string): PageExample | undefined {
  if ((NEEDS_DATABASE as readonly string[]).includes(code)) return { kind: "database" };
  const pair = pairs.get(code);
  if (pair === undefined) return undefined;
  return { kind: "pair", bad: pair.bad, fixed: pair.fixed };
}

/**
 * Offline pair for `code`, when one exists.
 *
 * @param code - Spec code
 * @returns The pair, or `undefined`
 */
export function offlineExample(code: string): OfflineExample | undefined {
  return pairs.get(code);
}

const empty = schema({ tables: [] }).catalog;
const notesTable = () => table("notes", { id: t.identity(), title: t.text() });
const notesCatalog = schema({ tables: [notesTable()] }).catalog;

const pool = {
  capabilities: {
    transactions: "interactive",
    stream: false,
    listen: false,
    cancel: false,
  },
  execute: () =>
    Promise.resolve({
      rows: [["170000", "PostgreSQL 17"]],
      count: 1,
      notices: [],
    }),
  batch: () => Promise.resolve([]),
  stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
  close: () => Promise.resolve(),
} as DriverPool;

/** A pool whose COMMIT is lost and whose check connection answers with `ask`. */
function lostCommit(ask: () => Promise<TransactionOutcome>): DriverPool {
  const done = { rows: [["7"]], count: 1, notices: [] };
  return {
    ...pool,
    outcome: ask,
    reserve: () =>
      Promise.resolve({
        execute: (text: string) =>
          text === "COMMIT"
            ? Promise.reject(
                new DriverError("Connection terminated unexpectedly", {
                  sqlstate: "08006",
                }),
              )
            : Promise.resolve(done),
        batch: () => Promise.resolve([]),
        release: () => Promise.resolve(),
      }),
  } as DriverPool;
}

function thrown(code: string, bad: () => unknown, fixed: () => unknown): void {
  pairs.set(code, {
    bad: sourceOf(bad),
    fixed: sourceOf(fixed),
    check: async () => {
      const got = await catchError(bad);
      if (got?.code !== code) throw new Error(`${code} bad produced ${got?.code ?? "nothing"}`);
      if (
        (got.kind === "invalid" || got.kind === "check") &&
        got.fix.summary === new OkmError(code, "probe").fix.summary
      ) {
        throw new Error(`${code} bad throws the generic fix for its kind`);
      }
      const after = (await catchError(fixed))?.code;
      if (after === code) throw new Error(`${code} fixed still produces it`);
    },
  });
}

function reported(
  code: string,
  bad: () => readonly string[] | Promise<readonly string[]>,
  fixed: () => readonly string[] | Promise<readonly string[]>,
): void {
  pairs.set(code, {
    bad: sourceOf(bad),
    fixed: sourceOf(fixed),
    check: async () => {
      const got = await bad();
      if (!got.includes(code))
        throw new Error(`${code} bad reported ${got.join(", ") || "nothing"}`);
      if ((await fixed()).includes(code)) throw new Error(`${code} fixed still reports it`);
    },
  });
}

function sourceOf(fn: () => unknown): string {
  return fn.toString().trim();
}

async function catchError(run: () => unknown): Promise<OkmError | undefined> {
  try {
    const value = run();
    if (value instanceof Promise) await value;
    return undefined;
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
}

function committedNote(): CommittedStep {
  const sql = "create table notes (id int)";
  return {
    migrationId: "0001_init",
    stepIndex: 0,
    kind: "create-table",
    sql,
    sqlHash: stepSqlHash(sql),
    stepClass: "create-table",
    catalogHash: "catalog",
    finishes: false,
  };
}

function failedMarker(sqlHash: string): StepJournal {
  const step = committedNote();
  return {
    read: () =>
      Promise.resolve({
        migrationId: step.migrationId,
        stepIndex: step.stepIndex,
        kind: step.kind,
        sqlHash,
        state: "failed",
        attempt: 1,
      }),
    start: () => Promise.resolve(),
    fail: () => Promise.resolve(),
    complete: () => Promise.resolve(),
  };
}

function unknownEngine(): StepEngine {
  return {
    probed: true,
    probe: () => Promise.resolve("unknown"),
    cleanup: () => Promise.resolve(),
    run: () => Promise.resolve(),
  };
}

function appliedEngine(): StepEngine {
  return {
    probed: true,
    probe: () => Promise.resolve("applied"),
    cleanup: () => Promise.resolve(),
    run: () => Promise.resolve(),
  };
}

thrown(
  "OKM1953",
  () => {
    parsePlan("-- class: contarct\n-- name: bad\n", "0001_bad.sql");
  },
  () => {
    parsePlan("-- class: expand\n-- name: ok\n\n-- no steps\n", "0001_ok.sql");
  },
);

function hand(sql: string, before: Catalog = empty): readonly string[] {
  return lintPlan(parsePlan(`-- class: contract\n\n${sql}\n`), before, before).map(
    (item) => item.code,
  );
}

function diffCodes(before: AnyTable, after: AnyTable): readonly string[] {
  const left = schema({ tables: [before] });
  const right = schema({ tables: [after] });
  const plan = planMigration({
    before: left.catalog,
    after: right.catalog,
    name: "example",
  });
  return lintPlan(plan, left.catalog, right.catalog).map((item: Finding) => item.code);
}

function schemaCodes(
  before: ReturnType<typeof schema>,
  after: ReturnType<typeof schema>,
): readonly string[] {
  const plan = planMigration({
    before: before.catalog,
    after: after.catalog,
    name: "example",
  });
  return lintPlan(plan, before.catalog, after.catalog).map((item) => item.code);
}

thrown(
  "OKM1848",
  async () => {
    const verdict = await checkScratch([
      "create table notes (title text)",
      "create index notes_now on notes ((now()))",
    ]);
    if (!verdict.ok) throw verdict.error;
  },
  async () => {
    const verdict = await checkScratch([
      "create table notes (title text)",
      "create index notes_lower on notes ((lower(title)))",
    ]);
    if (!verdict.ok) throw verdict.error;
  },
);

thrown(
  "OKM1012",
  () =>
    schema({
      traits: [timestamps()],
      tables: [table("notes", { id: t.text().primaryKey(), createdAt: t.text() })],
    }).catalog,
  () =>
    schema({
      traits: [timestamps()],
      tables: [table("notes", { id: t.text().primaryKey() })],
    }).catalog,
);

thrown(
  "OKM1020",
  () => {
    return schema({ tables: [table("notes", { email: t.citext() })] }).catalog;
  },
  () => {
    return schema({
      tables: [table("notes", { email: t.text() })],
    }).catalog;
  },
);

thrown(
  "OKM1023",
  () => {
    return schema({
      tables: [
        table("notes", { id: t.text().primaryKey() }),
        table("notes", { id: t.text().primaryKey() }),
      ],
    }).catalog;
  },
  () => {
    return schema({
      tables: [
        table("notes", { id: t.text().primaryKey() }),
        table("tasks", { id: t.text().primaryKey() }),
      ],
    }).catalog;
  },
);

thrown(
  "OKM1027",
  () => {
    parseCatalog("{");
  },
  () => {
    parseCatalog(serializeCatalog(empty));
  },
);

thrown(
  "OKM1040",
  () => {
    trait("bad", {
      fields: {},
      presets: { lock: (query: never) => query } as never,
    });
  },
  () => {
    trait("labeled", { fields: { label: t.text() } });
  },
);

thrown(
  "OKM1060",
  () => {
    t.domain("pos", t.integer(), sqlText``);
  },
  () => {
    t.domain("pos", t.integer(), sqlText`((VALUE > 0))`);
  },
);

thrown(
  "OKM1126",
  () => {
    assertParamCount(PG_PARAM_LIMIT + 1);
  },
  () => {
    assertParamCount(1);
  },
);

thrown(
  "OKM1401",
  () => {
    throw mapPostgresError(outcomeUnknown());
  },
  () => {
    throw mapPostgresError(new OkmError("invalid", "not a lost commit"));
  },
);

thrown(
  "OKM1541",
  () => {
    parseReplace("nope");
  },
  () => {
    parseReplace("notes.title.old=new");
  },
);

thrown(
  "OKM1546",
  () => {
    primaryKeyColumns([schema({ tables: [table("notes", { title: t.text() })] }).catalog], "notes");
  },
  () => {
    primaryKeyColumns([notesCatalog], "notes");
  },
);

thrown(
  "OKM1812",
  () => {
    schema({
      requires: { postgres: ">=17" },
      tables: [
        table("users", {
          id: t.id().default(sqlText`uuidv7()`),
          name: t.text(),
        }),
      ],
    });
  },
  () => {
    schema({
      requires: { postgres: ">=18" },
      tables: [
        table("users", {
          id: t.id().default(sqlText`uuidv7()`),
          name: t.text(),
        }),
      ],
    });
  },
);

thrown(
  "OKM1813",
  () =>
    schema({
      tables: [table("notes", { id: t.text().primaryKey() })],
      extensions: [extension("citext"), extension("citext")],
    }).catalog,
  () =>
    schema({
      tables: [table("notes", { id: t.text().primaryKey() })],
      extensions: [extension("citext")],
    }).catalog,
);

thrown(
  "OKM1822",
  () => {
    materializedView("titles", { tables: [], refresh: "concurrently" }, (q) =>
      q.sql({
        columns: [{ name: "title", type: t.text() }],
        query: sqlText`select title from notes`,
      }),
    );
  },
  () => {
    materializedView("titles", { tables: [] }, (q) =>
      q.sql({
        columns: [{ name: "title", type: t.text() }],
        query: sqlText`select title from notes`,
      }),
    );
  },
);

thrown(
  "OKM1900",
  () => {
    const peers: { readonly name: string }[] = [];
    const left = view("cycle_left", { tables: peers as never }, ((q: {
      readonly cycle_right: { find: () => unknown };
    }) => q.cycle_right.find()) as never);
    const right = view("cycle_right", { tables: peers as never }, ((q: {
      readonly cycle_left: { find: () => unknown };
    }) => q.cycle_left.find()) as never);
    peers.push(left, right);
    return schema({ tables: [], views: [left, right] }).catalog;
  },
  () =>
    schema({
      tables: [],
      views: [
        view("cycle_left", { tables: [] }, (q) =>
          q.sql({
            columns: [{ name: "id", type: t.text() }],
            query: sqlText`select 1 as id`,
          }),
        ),
      ],
    }).catalog,
);

thrown(
  "OKM1823",
  () => {
    fn("read", {
      returns: t.integer(),
      language: "sql",
      security: "definer",
      body: sqlText`select 1`,
    });
  },
  () => {
    fn("read", {
      returns: t.integer(),
      language: "sql",
      security: "definer",
      body: sqlText`select 1`,
      searchPath: "public",
    });
  },
);

thrown(
  "OKM1824",
  () => {
    fn("touch", {
      returns: triggerType,
      language: "plpgsql",
      body: sqlText`begin return new; end`,
    });
  },
  () => {
    fn("touch", {
      returns: triggerType,
      language: "plpgsql",
      body: sqlText`begin return new; end`,
      dependsOn: [],
    });
  },
);

thrown(
  "OKM1850",
  () => {
    assertTargetPolicy({ name: "default", protected: true }, "push", false);
  },
  () => {
    assertTargetPolicy({ name: "default", protected: true }, "check", false);
  },
);

thrown(
  "OKM1859",
  () => {
    assertTargetPolicy({ name: "default", protected: true, protection: "store" }, "push", true, {
      tty: false,
    });
  },
  () => {
    assertTargetPolicy({ name: "default", protected: true, protection: "store" }, "push", true, {
      tty: true,
    });
  },
);

thrown(
  "OKM1853",
  () => {
    selectTarget(
      {
        schema: "schema.ts",
        targets: {
          a: "postgres://localhost:5432/app",
          b: "postgres://localhost:5432/other",
        },
      },
      undefined,
    );
  },
  () => {
    selectTarget(
      {
        schema: "schema.ts",
        targets: {
          a: "postgres://localhost:5432/app",
          b: "postgres://localhost:5432/other",
        },
      },
      "a",
    );
  },
);

thrown(
  "OKM1845",
  () => {
    selectTarget({ schema: "schema.ts" }, undefined);
  },
  () => {
    selectTarget({ schema: "schema.ts", database: "postgres://localhost:5432/app" }, undefined);
  },
);

thrown(
  "OKM1946",
  () =>
    loadPgvector(() =>
      Promise.reject(new Error("Cannot find package '@electric-sql/pglite-pgvector'")),
    ),
  () => loadPgvector(() => Promise.resolve({ vector: { name: "vector" } })),
);

thrown(
  "OKM1947",
  () => assertBunFloor("1.4.5"),
  () => assertBunFloor("1.5.0"),
);

thrown(
  "OKM1402",
  () => {
    const lost = new DriverError("Connection terminated unexpectedly", {
      sqlstate: "08006",
    });
    markSent(lost);
    throw mapPostgresError(lost);
  },
  () => {
    throw mapPostgresError(
      new DriverError("Connection terminated unexpectedly", {
        sqlstate: "08006",
      }),
    );
  },
);

thrown(
  "OKM1131",
  () => {
    connect(pool, {
      schema: notesSchema(),
      tx: { onLostCommit: LostCommit.resolve },
    });
  },
  () => {
    connect(pool, {
      schema: notesSchema(),
      tx: { onLostCommit: LostCommit.unknown },
    });
  },
);

thrown(
  "OKM1403",
  async () => {
    const lost = lostCommit(() => Promise.reject(new Error("The check connection was refused.")));
    await connect(lost, { schema: notesSchema() }).tx(
      { onLostCommit: LostCommit.resolve },
      async () => undefined,
    );
  },
  async () => {
    const lost = lostCommit(() => Promise.resolve("committed"));
    await connect(lost, { schema: notesSchema() }).tx(
      { onLostCommit: LostCommit.resolve },
      async () => undefined,
    );
  },
);

thrown(
  "OKM1805",
  () => {
    throw mapPostgresError(new DriverError("The pool is closed.", { sqlstate: "08006" }), {
      closed: true,
    });
  },
  () => {
    throw mapPostgresError(new DriverError("Connection refused", { sqlstate: "08006" }));
  },
);

thrown(
  "OKM1944",
  () => {
    selectTarget({ schema: "schema.ts", database: "mysql://localhost:3306/app" }, undefined);
  },
  () => {
    selectTarget({ schema: "schema.ts", database: "postgres://localhost:5432/app" }, undefined);
  },
);

thrown(
  "OKM1852",
  () => {
    assertTargetAlias(
      listTargets({
        schema: "schema.ts",
        targets: {
          a: { url: "postgres://localhost:5432/app", protected: true },
          b: { url: "postgres://localhost:5432/app" },
        },
      }),
    );
  },
  () => {
    assertTargetAlias(
      listTargets({
        schema: "schema.ts",
        targets: {
          a: { url: "postgres://localhost:5432/app", protected: true },
          b: { url: "postgres://localhost:5432/app", protected: true },
        },
      }),
    );
  },
);

thrown(
  "OKM1854",
  () => {
    assertDirectConnection("postgres://u@db.example:6543/db", false);
  },
  () => {
    assertDirectConnection("postgres://u@db.example:5432/db", false);
  },
);

thrown(
  "OKM1860",
  () => {
    const registry: Registry = {
      "schema.core": {
        support: "refused",
        proof: "proof",
        alternative: "Use a table this dialect can create.",
      },
    };
    assertSupported(["schema.core"], registry, "sqlite");
  },
  () => {
    const registry: Registry = {
      "schema.core": { support: "native", proof: "proof" },
    };
    assertSupported(["schema.core"], registry, "sqlite");
  },
);

thrown(
  "OKM1890",
  () => {
    const logs = table("logs", { body: t.text() });
    const app = schema({ tables: [logs] });
    assertObserveKeys(app, ["logs"]);
  },
  () => {
    const logs = table("logs", { id: t.text().primaryKey(), body: t.text() });
    const app = schema({ tables: [logs] });
    assertObserveKeys(app, ["logs"]);
  },
);

thrown(
  "OKM2200",
  () => {
    throw new OkmError(
      "OKM2200",
      "The write-observer buffer dropped the oldest unit because it exceeded the pending-event ceiling.",
      {
        kind: "driver",
        fix: {
          summary:
            "Drain handlers with flush() more often, or raise maxPending on writeObserver. The write path does not wait.",
        },
      },
    );
  },
  () => {
    throw new OkmError("invalid", "not an observer overflow");
  },
);

const tasks = () => table("tasks", { id: t.identity(), title: t.text() });

reported(
  "OKM1511",
  () =>
    schemaCodes(schema({ tables: [tasks(), notesTable()] }), schema({ tables: [notesTable()] })),
  () => schemaCodes(schema({ tables: [] }), schema({ tables: [notesTable()] })),
);

reported(
  "OKM1512",
  () => diffCodes(tasks(), table("tasks", { id: t.identity() })),
  () => diffCodes(tasks(), tasks()),
);

reported(
  "OKM1513",
  () =>
    diffCodes(
      table("tasks", {
        id: t.identity(),
        status: enumColumn("color", ["red", "blue"]),
      }),
      table("tasks", { id: t.identity() }),
    ),
  () =>
    diffCodes(
      table("tasks", { id: t.identity() }),
      table("tasks", {
        id: t.identity(),
        status: enumColumn("color", ["red", "blue"]),
      }),
    ),
);

reported(
  "OKM1514",
  () =>
    diffCodes(
      table("tasks", {
        id: t.identity(),
        name: t.domain("label", t.text(), sqlText`((length(VALUE) > 0))`),
      }),
      table("tasks", { id: t.identity() }),
    ),
  () =>
    diffCodes(
      table("tasks", { id: t.identity() }),
      table("tasks", {
        id: t.identity(),
        name: t.domain("label", t.text(), sqlText`((length(VALUE) > 0))`),
      }),
    ),
);

reported(
  "OKM1515",
  () => {
    const answer = fn("answer", {
      returns: t.integer(),
      language: "sql",
      body: sqlText`select 1`,
    });
    return schemaCodes(
      schema({ tables: [tasks()], functions: [answer] }),
      schema({ tables: [tasks()] }),
    );
  },
  () => {
    const answer = fn("answer", {
      returns: t.integer(),
      language: "sql",
      body: sqlText`select 1`,
    });
    return schemaCodes(schema({ tables: [] }), schema({ tables: [tasks()], functions: [answer] }));
  },
);

reported(
  "OKM1516",
  () => {
    const listed = view("titles", { tables: [] }, (q) =>
      q.sql({
        columns: [{ name: "title", type: t.text() }],
        query: sqlText`select title from tasks`,
      }),
    );
    return schemaCodes(
      schema({ tables: [tasks()], views: [listed] }),
      schema({ tables: [tasks()] }),
    );
  },
  () => {
    const listed = view("titles", { tables: [] }, (q) =>
      q.sql({
        columns: [{ name: "title", type: t.text() }],
        query: sqlText`select title from tasks`,
      }),
    );
    return schemaCodes(schema({ tables: [] }), schema({ tables: [tasks()], views: [listed] }));
  },
);

reported(
  "OKM1517",
  () =>
    schemaCodes(
      schema({ tables: [tasks()], extensions: [extension("pgcrypto")] }),
      schema({ tables: [tasks()] }),
    ),
  () =>
    schemaCodes(
      schema({ tables: [] }),
      schema({ tables: [tasks()], extensions: [extension("pgcrypto")] }),
    ),
);

reported(
  "OKM1518",
  () => {
    const stored = materializedView("titles", { tables: [] }, (q) =>
      q.sql({
        columns: [{ name: "title", type: t.text() }],
        query: sqlText`select title from tasks`,
      }),
    );
    return schemaCodes(
      schema({ tables: [tasks()], views: [stored] }),
      schema({ tables: [tasks()] }),
    );
  },
  () => {
    const stored = materializedView("titles", { tables: [] }, (q) =>
      q.sql({
        columns: [{ name: "title", type: t.text() }],
        query: sqlText`select title from tasks`,
      }),
    );
    return schemaCodes(schema({ tables: [] }), schema({ tables: [tasks()], views: [stored] }));
  },
);

reported(
  "OKM1510",
  () => hand("-- okm-allow OKM1511:\ndrop table notes"),
  () => hand("create table notes (id int)"),
);

function weakAllows(sql: string): readonly string[] {
  const plan = parsePlan(`-- class: contract\n\n${sql}\n`);
  const entries = plan.steps.flatMap((step, index) =>
    (step.allows ?? []).map((allow) => ({
      migration: "0002_drop_notes",
      step: index + 1,
      code: allow.code,
      ruleClass: "destructive" as const,
      destructive: true,
      reason: allow.reason,
    })),
  );
  return allowFindings(entries).map((item) => item.code);
}

reported(
  "OKM2300",
  () => weakAllows("-- okm-allow OKM1511: ok\ndrop table notes"),
  () =>
    weakAllows(
      "-- okm-allow OKM1511: notes moved to the archive schema and the export was verified\ndrop table notes",
    ),
);

const plain: MigrateConfig = { schema: "./schema.ts" };
const directUrl = "postgres://app:secret@db.example.com:5432/app";
const quiet = {
  metaPresent: true,
  role: { superuser: false, bypassRls: false },
  ownedTables: 0,
  sessionLockMs: 5_000,
  sessionStatementMs: 30_000,
  serverMajor: 17,
  minimum: undefined,
  roleConfig: "not-set",
  extensions: {
    required: [],
    versions: new Map<string, string>(),
    refusal: undefined,
  },
  invokerGaps: [],
  sequences: [],
  pooler: { pooled: false, provenDirect: true },
} as const;

function productionCodes(protection: "open" | "project", config: MigrateConfig): readonly string[] {
  const report = buildReport(
    {
      target: { name: "production", protection, url: directUrl },
      config,
      allowPooler: false,
    },
    quiet,
  );
  const codes = report.findings.flatMap((item) => (item.code === undefined ? [] : [item.code]));
  return report.summary.fail > 0 ? [...codes, PRODUCTION_FAILED_CODE] : codes;
}

reported(
  "OKM2201",
  () =>
    timeoutFindings({ ...plain, timeouts: { lock: 0 } }, 0, 0).flatMap((item) => item.code ?? []),
  () =>
    timeoutFindings({ ...plain, timeouts: { lock: 5_000 } }, 5_000, 30_000).flatMap(
      (item) => item.code ?? [],
    ),
);

reported(
  "OKM2202",
  () => productionCodes("open", plain),
  () => productionCodes("project", plain),
);

function invokerCodes(gaps: readonly string[]): readonly string[] {
  const report = buildReport(
    {
      target: { name: "production", protection: "project", url: directUrl },
      config: plain,
      allowPooler: false,
    },
    { ...quiet, invokerGaps: gaps },
  );
  return report.findings.flatMap((item) => (item.code === undefined ? [] : [item.code]));
}

reported(
  "OKM1902",
  () => invokerCodes(["notes"]),
  () => invokerCodes([]),
);

reported(
  "OKM2203",
  () => [
    poolerFinding(
      detectPooler({
        url: "postgres://app:secret@db-pooler.example.com:5432/app",
      }),
      false,
    ).code ?? "",
  ],
  () => [poolerFinding(detectPooler({ url: directUrl }), false).code ?? ""],
);

reported(
  "OKM2204",
  () => productionCodes("open", plain),
  () => productionCodes("project", plain),
);

const sequenceRoles = {
  migration: { name: "okm_migrate" },
  app: { name: "okm_app" },
};

reported(
  "OKM2118",
  () => {
    const built = schema({
      tables: [
        table("docs", {
          tenantId: t.uuid(),
          number: sequence("doc_no").column({ scope: ["tenantId"] }),
        }),
      ],
    });
    const catalog = attachRoles(built.catalog, sequenceRoles);
    return schemaAdvice({ catalog, model: built.model }, [], {}).advice.map((item) => item.code);
  },
  () => {
    const built = schema({
      tables: [
        table(
          "docs",
          {
            tenantId: t.uuid(),
            number: sequence("doc_no").column({ scope: ["tenantId"] }),
          },
          { traits: [archivable()] },
        ),
      ],
    });
    const catalog = attachRoles(built.catalog, sequenceRoles);
    return schemaAdvice({ catalog, model: built.model }, [], {}).advice.map((item) => item.code);
  },
);

reported(
  "OKM2119",
  () => {
    const built = schema({
      tables: [
        table(
          "years",
          {
            issued: t.date(),
            number: sequence("year_no", { reset: "year" }).column({
              resetBy: "issued",
            }),
          },
          { indexes: (columns) => [index(columns.number).unique()] },
        ),
      ],
    });
    return schemaAdvice({ catalog: built.catalog, model: built.model }, [], {}).advice.map(
      (item) => item.code,
    );
  },
  () => {
    const built = schema({
      tables: [
        table("years", {
          issued: t.date(),
          number: sequence("year_no", { reset: "year" }).column({
            resetBy: "issued",
          }),
        }),
      ],
    });
    return schemaAdvice({ catalog: built.catalog, model: built.model }, [], {}).advice.map(
      (item) => item.code,
    );
  },
);

reported(
  "OKM2120",
  () => {
    const before = schema({
      tables: [table("ids", { id: t.identity({ start: 1 }) })],
    }).catalog;
    const after = schema({
      tables: [table("ids", { id: t.identity({ start: 4 }) })],
    }).catalog;
    return (planMigration({ before, after, name: "start" }).warnings ?? []).flatMap(
      (item) => item.code ?? [],
    );
  },
  () => {
    const after = schema({
      tables: [table("ids", { id: t.identity({ start: 4 }) })],
    }).catalog;
    return (planMigration({ before: after, after, name: "start" }).warnings ?? []).flatMap(
      (item) => item.code ?? [],
    );
  },
);

thrown(
  "OKM2121",
  () => {
    const after = schema({
      tables: [table("docs", { number: sequence({ min: 5, max: 1 }).column() })],
    }).catalog;
    assertSeries(after);
  },
  () => {
    const after = schema({
      tables: [table("docs", { number: sequence({ min: 1, max: 5 }).column() })],
    }).catalog;
    assertSeries(after);
  },
);

thrown(
  "OKM2122",
  () => {
    const after = schema({
      tables: [
        table("docs", {
          number: t.bigint().default(sqlText`nextval('missing'::regclass)`),
        }),
      ],
    }).catalog;
    assertSeries(after);
  },
  () => {
    const after = schema({
      tables: [table("docs", { number: sequence().column() })],
    }).catalog;
    assertSeries(after);
  },
);

thrown(
  "OKM2124",
  () => {
    alterSequence(
      {
        name: "n",
        definition: {
          dataType: "bigint",
          start: "1",
          increment: "1",
          cycle: false,
        },
      },
      {
        name: "n",
        definition: {
          dataType: "integer",
          start: "1",
          increment: "1",
          cycle: false,
        },
      },
      "public",
    );
  },
  () => {
    alterSequence(
      {
        name: "n",
        definition: {
          dataType: "bigint",
          start: "1",
          increment: "1",
          cycle: false,
        },
      },
      {
        name: "n",
        definition: {
          dataType: "bigint",
          start: "1",
          increment: "1",
          cycle: false,
        },
      },
      "public",
    );
  },
);

reported(
  "OKM2123",
  () => {
    const built = schema({
      tables: [
        table("years", {
          issued: t.timestamptz(),
          number: sequence("year_no", {
            reset: "year",
            timeZone: "Asia/Riyadh",
          }).column({
            resetBy: "issued",
          }),
          reference: t.text().generated((columns) => {
            const issued = columns.issued;
            if (issued === undefined) return sqlText`0`;
            return sqlText`extract(year from ${issued})`;
          }),
        }),
      ],
    });
    return schemaAdvice({ catalog: built.catalog, model: built.model }, [], {}).advice.map(
      (item) => item.code,
    );
  },
  () => {
    const built = schema({
      tables: [
        table("years", {
          issued: t.timestamptz(),
          number: sequence("year_no", {
            reset: "year",
            timeZone: "Asia/Riyadh",
          }).column({
            resetBy: "issued",
          }),
          reference: t.text().generated((columns) => {
            const issued = columns.issued;
            if (issued === undefined) return sqlText`0`;
            return sqlText`extract(year from ${issued} at time zone 'Asia/Riyadh')`;
          }),
        }),
      ],
    });
    return schemaAdvice({ catalog: built.catalog, model: built.model }, [], {}).advice.map(
      (item) => item.code,
    );
  },
);

reported(
  "OKM2128",
  () => {
    const built = schema({
      tables: [
        table(
          "holds",
          {
            id: t.identity(),
            startsAt: t.timestamptz(),
            endsAt: t.timestamptz(),
          },
          {
            exclusions: (columns) => ({
              one: {
                on: [[range(columns.startsAt, columns.endsAt), "overlaps"]],
              },
            }),
          },
        ),
      ],
    });
    return schemaAdvice({ catalog: built.catalog, model: built.model }, [], {}).advice.map(
      (item) => item.code,
    );
  },
  () => {
    const built = schema({
      tables: [
        table(
          "holds",
          {
            id: t.identity(),
            startsAt: t.timestamptz(),
            endsAt: t.timestamptz(),
          },
          {
            checks: {
              ordered: (columns) => sqlText`${columns.startsAt} < ${columns.endsAt}`,
            },
            exclusions: (columns) => ({
              one: {
                on: [[range(columns.startsAt, columns.endsAt), "overlaps"]],
              },
            }),
          },
        ),
      ],
    });
    return schemaAdvice({ catalog: built.catalog, model: built.model }, [], {}).advice.map(
      (item) => item.code,
    );
  },
);

reported(
  "OKM2132",
  () =>
    adviceCodes(
      schema({
        tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
        tables: [table("tasks", { id: t.identity(), title: t.text() })],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
        tables: [
          table(
            "tasks",
            { id: t.identity(), title: t.text() },
            { indexes: (columns) => [index(columns.title)] },
          ),
        ],
      }),
    ),
);

reported(
  "OKM2213",
  () => {
    const built = schema({
      tables: [
        table(
          "users",
          { id: t.identity(), email: t.text() },
          { indexes: (columns) => [index(sqlText`lower(${columns.email})`)] },
        ),
      ],
    });
    // The scratch check needs @electric-sql/pglite. Without it the index is listed as unverified.
    const unverified = [{ what: "index users_expr_idx", fix: "bun add -d @electric-sql/pglite" }];
    return schemaAdvice(
      { catalog: built.catalog, model: built.model },
      [],
      {},
      undefined,
      unverified,
    ).advice.map((item) => item.code);
  },
  () => {
    const built = schema({
      tables: [
        table(
          "users",
          { id: t.identity(), email: t.text() },
          { indexes: (columns) => [index(sqlText`lower(${columns.email})`)] },
        ),
      ],
    });
    return schemaAdvice({ catalog: built.catalog, model: built.model }, [], {}).advice.map(
      (item) => item.code,
    );
  },
);

thrown(
  "OKM1931",
  () => {
    const log = fn("log_ddl", {
      returns: eventTriggerType,
      language: "plpgsql",
      body: sqlText`begin end`,
    });
    trigger("log_ddl", {
      kind: "event",
      event: "login" as "ddl_command_end",
      calls: log,
    });
  },
  () => {
    const log = fn("log_ddl", {
      returns: eventTriggerType,
      language: "plpgsql",
      body: sqlText`begin end`,
    });
    schema({
      tables: [],
      functions: [log],
      triggers: [
        trigger("log_ddl", {
          kind: "event",
          event: "ddl_command_end",
          calls: log,
        }),
      ],
    });
  },
);

reported(
  "OKM2129",
  () => {
    const log = fn("log_ddl", {
      returns: eventTriggerType,
      language: "plpgsql",
      body: sqlText`begin end`,
    });
    const built = schema({
      tables: [],
      functions: [log],
      triggers: [
        trigger("log_ddl", {
          kind: "event",
          event: "sql_drop",
          tags: ["CREATE TABLE"],
          calls: log,
        }),
      ],
    });
    return schemaAdvice({ catalog: built.catalog, model: built.model }, [], {}).advice.map(
      (item) => item.code,
    );
  },
  () => {
    const log = fn("log_ddl", {
      returns: eventTriggerType,
      language: "plpgsql",
      body: sqlText`begin end`,
    });
    const built = schema({
      tables: [],
      functions: [log],
      triggers: [
        trigger("log_ddl", {
          kind: "event",
          event: "sql_drop",
          tags: ["DROP TABLE"],
          calls: log,
        }),
      ],
    });
    return schemaAdvice({ catalog: built.catalog, model: built.model }, [], {}).advice.map(
      (item) => item.code,
    );
  },
);

thrown(
  "OKM1932",
  () => {
    const built = schema({
      tables: [
        table(
          "events",
          { id: t.integer().primaryKey(), at: t.timestamptz() },
          {
            partition: partition({
              by: "range",
              key: "at",
              width: "month",
              timeZone: "UTC",
              origin: "2026-01-01",
              ahead: 1,
            }),
          },
        ),
      ],
    });
    if (built.catalog.objects.length === 0) throw new Error("OKM1932 example built nothing");
  },
  () => {
    const built = schema({
      tables: [
        table(
          "events",
          { id: t.integer(), at: t.timestamptz() },
          {
            primaryKey: ["id", "at"],
            partition: partition({
              by: "range",
              key: "at",
              width: "month",
              timeZone: "UTC",
              origin: "2026-01-01",
              ahead: 1,
            }),
          },
        ),
      ],
    });
    if (built.catalog.objects.length === 0) throw new Error("OKM1932 example built nothing");
  },
);

reported(
  "OKM2130",
  () => {
    const built = schema({
      tables: [
        table(
          "regions",
          { id: t.integer(), region: t.text() },
          {
            primaryKey: ["id", "region"],
            partition: partition({ by: "list", key: "region" }),
            partitions: { eu: { in: ["eu"] }, rest: { default: true } },
          },
        ),
      ],
    });
    return schemaAdvice({ catalog: built.catalog, model: built.model }, [], {}).advice.map(
      (item) => item.code,
    );
  },
  () => {
    const built = schema({
      tables: [
        table(
          "regions",
          { id: t.integer(), region: t.text() },
          {
            primaryKey: ["id", "region"],
            partition: partition({ by: "list", key: "region" }),
            partitions: { eu: { in: ["eu"] } },
          },
        ),
      ],
    });
    return schemaAdvice({ catalog: built.catalog, model: built.model }, [], {}).advice.map(
      (item) => item.code,
    );
  },
);

function doctorRows(kind: "behind" | "clear" | "range" | "counter"): {
  execute(text: string): Promise<{
    rows: (string | null)[][];
    count: number;
    notices: [];
  }>;
} {
  const marker =
    '-- okm-series {"series":{"name":"doc_no","as":"bigint","start":"1","increment":"1","counter":true,"scope":[{"name":"tenant","type":"text"}]},"table":"docs","column":"number","counter":"okm_ctr_doc_no","next":"n","assign":"a","index":"i"}';
  return {
    async execute(text: string) {
      if (text.includes("savepoint")) return { rows: [], count: 0, notices: [] };
      if (text.includes("from pg_class c")) {
        // name, min, max, oid, owned table, owned column, whether the role may read the sequence
        if (kind === "behind") {
          return {
            rows: [["ids_id_seq", "1", "9223372036854775807", "1", "ids", "id", "true"]],
            count: 1,
            notices: [],
          };
        }
        if (kind === "range") {
          return {
            rows: [["n_seq", "1", "100", "1", "", "", "true"]],
            count: 1,
            notices: [],
          };
        }
        if (kind === "clear") {
          return {
            rows: [["ids_id_seq", "1", "9223372036854775807", "1", "ids", "id", "true"]],
            count: 1,
            notices: [],
          };
        }
        return { rows: [], count: 0, notices: [] };
      }
      if (text.includes("pg_sequence_last_value")) {
        const last = kind === "behind" ? null : kind === "range" ? "60" : "40";
        return { rows: [[last]], count: 1, notices: [] };
      }
      if (text.includes("okm-series")) {
        return kind === "counter"
          ? { rows: [[marker]], count: 1, notices: [] }
          : { rows: [], count: 0, notices: [] };
      }
      if (text.includes("okm_ctr_")) {
        return { rows: [["1"]], count: 1, notices: [] };
      }
      if (text.includes("max(")) {
        if (kind === "counter") return { rows: [["a", "", "5"]], count: 1, notices: [] };
        return { rows: [["40"]], count: 1, notices: [] };
      }
      return { rows: [], count: 0, notices: [] };
    },
  };
}

async function doctorCodes(
  kind: "behind" | "clear" | "range" | "counter",
): Promise<readonly string[]> {
  const findings = await sequenceFindings(doctorRows(kind), "public");
  return findings.flatMap((item) => (item.code === undefined ? [] : [item.code]));
}

reported(
  "OKM2205",
  () => doctorCodes("behind"),
  () => doctorCodes("clear"),
);

reported(
  "OKM2206",
  () => doctorCodes("range"),
  () => doctorCodes("clear"),
);

reported(
  "OKM2207",
  () => doctorCodes("counter"),
  () => doctorCodes("clear"),
);

reported(
  "OKM1542",
  () => hand("insert into notes (title) values ('a')"),
  () => hand("create table notes (id int)"),
);

reported(
  "OKM1550",
  () => hand("alter table notes disable row level security"),
  () => hand("create table notes (id int)"),
);

reported(
  "OKM1551",
  () => hand("commit"),
  () => hand("create table notes (id int)"),
);

reported(
  "OKM1557",
  () => hand("-- transactional: false\nvacuum analyze notes"),
  () => hand("-- probe: select true\n-- transactional: false\nvacuum analyze notes"),
);

reported(
  "OKM1558",
  () => hand("-- probe: delete from notes\n-- transactional: false\nvacuum analyze notes"),
  () => hand("-- probe: select true\n-- transactional: false\nvacuum analyze notes"),
);

thrown(
  "OKM1559",
  () =>
    planMigration(
      { before: empty, after: notesCatalog, name: "empty" },
      { ...postgresDialect, lower: () => [] },
    ),
  () => planMigration({ before: empty, after: notesCatalog, name: "table" }),
);

thrown(
  "OKM1553",
  () =>
    resumeCommittedStep(committedNote(), failedMarker(committedNote().sqlHash), unknownEngine(), {
      wait: ONCE,
      wrap: (error) => error as OkmError,
    }),
  () =>
    resumeCommittedStep(committedNote(), failedMarker(committedNote().sqlHash), appliedEngine(), {
      wait: ONCE,
      wrap: (error) => error as OkmError,
    }),
);

thrown(
  "OKM1556",
  () =>
    resumeCommittedStep(
      committedNote(),
      failedMarker(stepSqlHash("create table other (id int)")),
      appliedEngine(),
      {
        wait: ONCE,
        wrap: (error) => error as OkmError,
      },
    ),
  () =>
    resumeCommittedStep(committedNote(), failedMarker(committedNote().sqlHash), appliedEngine(), {
      wait: ONCE,
      wrap: (error) => error as OkmError,
    }),
);

reported(
  "OKM1525",
  () => hand("alter table notes add column extra text not null", notesCatalog),
  () => hand("alter table notes add column extra text", notesCatalog),
);

reported(
  "OKM1526",
  () => hand("alter table notes alter column title drop default", notesCatalog),
  () => hand("alter table notes add column extra text", notesCatalog),
);

reported(
  "OKM1529",
  () => hand("create unique index notes_title on notes (title)", notesCatalog),
  () => hand("create index notes_title on notes (title)", notesCatalog),
);

reported(
  "OKM1534",
  () => hand("create index notes_title on notes (title)", notesCatalog),
  () => hand("create index concurrently notes_title on notes (title)", notesCatalog),
);

reported(
  "OKM1539",
  () =>
    lintCatalog(
      schema({
        tables: [table("tasks", { id: t.identity(), at: t.timestamp() })],
      }).catalog,
    ).map((item) => item.code),
  () =>
    lintCatalog(
      schema({
        tables: [table("tasks", { id: t.identity(), at: t.timestamptz() })],
      }).catalog,
    ).map((item) => item.code),
);

reported(
  "OKM1540",
  () =>
    lintCatalog(
      schema({
        tables: [table("tasks", { id: t.identity(), name: t.varchar(20) })],
      }).catalog,
    ).map((item) => item.code),
  () =>
    lintCatalog(
      schema({ tables: [table("tasks", { id: t.identity(), name: t.text() })] }).catalog,
    ).map((item) => item.code),
);

reported(
  "OKM1544",
  () =>
    lintCatalog(
      schema({ tables: [table("tasks", { id: t.identity(), body: t.json() })] }).catalog,
    ).map((item) => item.code),
  () =>
    lintCatalog(
      schema({
        tables: [table("tasks", { id: t.identity(), body: t.jsonb() })],
      }).catalog,
    ).map((item) => item.code),
);

reported(
  "OKM1543",
  () =>
    lintCatalog(
      withColumn(schema({ tables: [tasks()] }).catalog, "title", {
        dataType: "int4",
        defaultExpression: "nextval('tasks_title_seq'::regclass)",
      }),
    ).map((item) => item.code),
  () => lintCatalog(schema({ tables: [tasks()] }).catalog).map((item) => item.code),
);

reported(
  "OKM1545",
  () =>
    lintCatalog(
      withColumn(schema({ tables: [tasks()] }).catalog, "id", {
        identity: { always: false },
      }),
    ).map((item) => item.code),
  () => lintCatalog(schema({ tables: [tasks()] }).catalog).map((item) => item.code),
);

reported(
  "OKM1552",
  () => {
    const declared = schema({
      tables: [table("tasks", { n: t.domain("pos", t.integer(), sqlText`VALUE > 0`) })],
    }).catalog;
    const stored = {
      ...declared,
      objects: declared.objects.map((object) => {
        if (
          object.kind === "type" &&
          object.identity.name === "pos" &&
          "check" in object.definition
        ) {
          return {
            ...object,
            definition: { ...object.definition, check: "((VALUE > 0))" },
          };
        }
        return object;
      }),
    };
    const steps = planMigration({
      before: empty,
      after: declared,
      name: "reprint",
    }).steps;
    return reprintHits(declared, stored, steps).map((item) => item.code);
  },
  () => {
    const declared = schema({
      tables: [table("tasks", { n: t.domain("pos", t.integer(), sqlText`VALUE > 0`) })],
    }).catalog;
    const steps = planMigration({
      before: empty,
      after: declared,
      name: "reprint",
    }).steps;
    return reprintHits(declared, declared, steps).map((item) => item.code);
  },
);

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";

function notesSchema() {
  return schema({
    tables: [table("notes", { id: t.identity(), title: t.text() })],
  });
}

function notesClient() {
  return connect(pool, { schema: notesSchema() });
}

thrown(
  "OKM1021",
  () => {
    schema({
      tables: [
        table("users", { email: t.text() }),
        table("tasks", { ownerId: t.uuid().references("users") }),
      ],
    });
  },
  () => {
    schema({
      tables: [
        table("users", { id: t.uuid().primaryKey(), email: t.text() }),
        table("tasks", { ownerId: t.uuid().references("users") }),
      ],
    });
  },
);

thrown(
  "OKM1022",
  () => {
    schema({
      tables: [
        table("users", { id: t.id() }),
        table("tasks", { ownerId: t.integer().references("users") }),
      ],
    });
  },
  () => {
    schema({
      tables: [
        table("users", { id: t.id() }),
        table("tasks", { ownerId: t.uuid().references("users") }),
      ],
    });
  },
);

thrown(
  "OKM1024",
  () => checkProject(tableProject(true)),
  () => checkProject(tableProject(false)),
);

thrown(
  "OKM1026",
  () => {
    const provenance = { origin: "file" as const, name: "db/tasks.ts" };
    const ns = staticNamespace("public");
    const parent = { namespace: ns, name: "tasks" };
    const left = { kind: "column" as const, parent, name: "alpha" };
    const right = { kind: "column" as const, parent, name: "beta" };
    buildCatalog([
      catalogTable({ namespace: ns, name: "tasks", provenance }),
      catalogColumn({
        parent,
        name: "alpha",
        dataType: "text",
        nullable: false,
        provenance,
        dependencies: [right],
      }),
      catalogColumn({
        parent,
        name: "beta",
        dataType: "text",
        nullable: false,
        provenance,
        dependencies: [left],
      }),
    ]);
  },
  () => {
    const provenance = { origin: "file" as const, name: "db/tasks.ts" };
    const ns = staticNamespace("public");
    const parent = { namespace: ns, name: "tasks" };
    buildCatalog([
      catalogTable({ namespace: ns, name: "tasks", provenance }),
      catalogColumn({
        parent,
        name: "id",
        dataType: "text",
        nullable: false,
        provenance,
      }),
    ]);
  },
);

thrown(
  "OKM1052",
  async () => {
    const db = connect(pool, {
      schema: schema({
        tables: [
          table("notes", { id: t.identity(), title: t.text() }),
          table("files", { id: t.identity() }, { traits: [archivable()] }),
        ],
      }),
    });
    const handle = db.notes as unknown as {
      archive(input: unknown): Promise<unknown>;
    };
    await handle.archive({ where: { id: "1" } });
  },
  async () => {
    const db = connect(pool, {
      schema: schema({
        tables: [table("files", { id: t.identity() }, { traits: [archivable()] })],
      }),
    });
    const handle = db.files as unknown as {
      archive(input: unknown): Promise<unknown>;
    };
    await handle.archive({ where: { id: "1" } });
  },
);

thrown(
  "OKM1101",
  async () => notesClient().notes.find({}),
  async () => notesClient().notes.find({ limit: 1 }),
);

thrown(
  "OKM1102",
  async () => {
    await notesClient().notes.delete({});
  },
  async () => {
    await notesClient().notes.delete({ where: { id: "1" } });
  },
);

thrown(
  "OKM1129",
  async () => {
    await notesClient().notes.delete({ where: { id: undefined } as never });
  },
  async () => {
    await notesClient().notes.delete({ where: { id: "1" } });
  },
);

thrown(
  "OKM1104",
  async () => {
    await notesClient().notes.insert({ title: "a" }, {
      onConflict: { on: "title", return: true },
    } as never);
  },
  async () => {
    await notesClient().notes.insert({ title: "a" }, {
      onConflict: { on: "id", return: true },
    } as never);
  },
);

thrown(
  "OKM1105",
  async () => {
    const comments = table("comments", {
      id: t.identity(),
      noteId: t.bigint().references("notes"),
      body: t.text(),
    });
    const notes = table(
      "notes",
      { id: t.identity(), title: t.text() },
      { relations: { comments: many("comments", "noteId") } },
    );
    const db = connect(pool, { schema: schema({ tables: [notes, comments] }) });
    await db.notes.find({ limit: 1, include: { comments: true } } as never);
  },
  async () => {
    const comments = table("comments", {
      id: t.identity(),
      noteId: t.bigint().references("notes"),
      body: t.text(),
    });
    const notes = table(
      "notes",
      { id: t.identity(), title: t.text() },
      { relations: { comments: many("comments", "noteId") } },
    );
    const db = connect(pool, { schema: schema({ tables: [notes, comments] }) });
    await db.notes.find({ limit: 1, include: { comments: { limit: 1 } } });
  },
);

thrown(
  "OKM1111",
  async () => {
    await notesClient().tx(async () => undefined);
  },
  async () => {
    await notesClient().notes.find({ limit: 1 });
  },
);

thrown(
  "OKM1120",
  async () => {
    await notesClient().notes.find({
      limit: 1,
      where: { missing: "x" } as never,
    });
  },
  async () => {
    await notesClient().notes.find({ limit: 1, where: { title: "x" } });
  },
);

thrown(
  "OKM1121",
  async () => {
    await notesClient().notes.find({ limit: 1, where: or([{}]) });
  },
  async () => {
    await notesClient().notes.find({
      limit: 1,
      where: or([{ title: "a" }, { title: "b" }]),
    });
  },
);

thrown(
  "OKM1122",
  () => {
    ident("");
  },
  () => {
    ident("title");
  },
);

thrown(
  "OKM1123",
  () => {
    table("notes", { id: t.identity(), secret: t.text().hidden() }).filters({
      allow: { secret: ["eq"] },
    });
  },
  () => {
    table("notes", {
      id: t.identity(),
      title: t.text(),
      secret: t.text().hidden(),
    }).filters({
      allow: { title: ["eq"] },
    });
  },
);

thrown(
  "OKM1124",
  async () => {
    await notesClient().notes.aggregate({
      select: { total: { sum: "title" } },
    });
  },
  async () => {
    await notesClient().notes.aggregate({ count: true });
  },
);

thrown(
  "OKM1125",
  async () => {
    class Row {
      id = "";
    }
    await raw(notesClient().notes, Row, "read", fragment`select ${fragment.column} from notes`);
  },
  async () => {
    class Row {
      id = "";
    }
    await raw(notesClient().notes, Row, "read", fragment`select ${ident("id")} from notes`);
  },
);

function relationClient() {
  const projects = table("projects", {
    id: t.text().primaryKey(),
    name: t.text(),
  });
  const tasks = table(
    "tasks",
    {
      id: t.text().primaryKey(),
      title: t.text(),
      projectId: t.text().nullable().references("projects"),
    },
    { relations: { project: one("projects", "projectId") } },
  );
  return connect(pool, { schema: schema({ tables: [projects, tasks] }) });
}

thrown(
  "OKM1127",
  async () => {
    await relationClient().tasks.find({
      distinct: ["title"],
      orderBy: { title: "asc", project: { name: "asc" } },
      limit: 5,
    });
  },
  async () => {
    await relationClient().tasks.find({
      distinct: ["title"],
      orderBy: { title: "asc" },
      limit: 5,
    });
  },
);

thrown(
  "OKM1128",
  async () => {
    await relationClient().tasks.aggregate({
      count: true,
      orderBy: { project: { name: "asc" } } as never,
    });
  },
  async () => {
    await relationClient().tasks.aggregate({
      count: true,
      orderBy: { count: "desc" },
    });
  },
);

thrown(
  "OKM1130",
  async () => {
    await notesClient().notes.page({ limit: 1, after: "not-a-cursor" });
  },
  async () => {
    await notesClient().notes.page({ limit: 1 });
  },
);

thrown(
  "OKM1190",
  async () => {
    const db = connect(pool, {
      schema: schema({
        tables: [
          table("notes", {
            id: t.text().primaryKey(),
            title: t.text(),
            role: t.text().guarded(),
          }),
        ],
      }),
    });
    await db.notes.insert({ id: "a", title: "g", role: "admin" } as never);
  },
  async () => {
    const db = connect(pool, {
      schema: schema({
        tables: [
          table("notes", {
            id: t.text().primaryKey(),
            title: t.text(),
            role: t.text().guarded(),
          }),
        ],
      }),
    });
    await db.notes.insert({ id: "a", title: "g" });
  },
);

thrown(
  "OKM1200",
  async () => {
    const tasks = table("tasks", {
      title: t.text().validate([v.min(1, "short")]),
    });
    const shapes = validators(schema({ tables: [tasks] })) as unknown as Shapes;
    await shapes.tasks.insert.validate({ title: "" });
  },
  async () => {
    const tasks = table("tasks", {
      title: t.text().validate([v.min(1, "short")]),
    });
    const shapes = validators(schema({ tables: [tasks] })) as unknown as Shapes;
    await shapes.tasks.insert.validate({ title: "ok" });
  },
);

thrown(
  "OKM1203",
  () => {
    const notes = table("notes", {
      title: t.text().validate([v.min(1, "short")]),
    });
    const shapes = validators(schema({ tables: [notes] })) as unknown as Shapes;
    return shapes.notes.insert.jsonSchema("draft-04");
  },
  () => {
    const notes = table("notes", {
      title: t.text().validate([v.min(1, "short")]),
    });
    const shapes = validators(schema({ tables: [notes] })) as unknown as Shapes;
    return shapes.notes.insert.jsonSchema("draft-2020-12");
  },
);

thrown(
  "OKM1210",
  () => {
    decodeBigintNumber("nope");
  },
  () => {
    decodeBigintNumber("1");
  },
);

reported(
  "OKM1519",
  () => hand("alter table notes rename column title to name", notesCatalog),
  () => hand("alter table notes add column extra text", notesCatalog),
);

reported(
  "OKM1523",
  () => hand("alter table notes rename to tasks", notesCatalog),
  () => hand("alter table notes add column extra text", notesCatalog),
);

reported(
  "OKM1524",
  () => diffCodes(tasks(), table("tasks", { id: t.identity(), title: t.integer() })),
  () => diffCodes(tasks(), tasks()),
);

reported(
  "OKM1527",
  () =>
    diffCodes(
      table("tasks", { id: t.identity(), title: t.varchar(30) }),
      table("tasks", { id: t.identity(), title: t.varchar(20) }),
    ),
  () =>
    diffCodes(
      table("tasks", { id: t.identity(), title: t.varchar(20) }),
      table("tasks", { id: t.identity(), title: t.varchar(30) }),
    ),
);

reported(
  "OKM1528",
  () => hand("alter table notes add constraint notes_title unique (title)", notesCatalog),
  () => hand("alter table notes add column extra text", notesCatalog),
);

thrown(
  "OKM1530",
  () => {
    planMigration({
      before: schema({
        tables: [table("tasks", { id: t.identity(), title: t.text() })],
      }).catalog,
      after: schema({
        tables: [table("tasks", { id: t.identity(), name: t.text() })],
      }).catalog,
      name: "example",
    });
  },
  () => {
    const after = schema({
      tables: [
        table("tasks", {
          id: t.identity(),
          name: t.text().renamedFrom("title"),
        }),
      ],
    });
    planMigration({
      before: schema({
        tables: [table("tasks", { id: t.identity(), title: t.text() })],
      }).catalog,
      after: after.catalog,
      renames: schemaDeclarations(after).renames,
      name: "example",
    });
  },
);

reported(
  "OKM1531",
  () =>
    hand("alter table notes add constraint notes_title check (length(title) > 0)", notesCatalog),
  () =>
    hand(
      "alter table notes add constraint notes_title check (length(title) > 0) not valid",
      notesCatalog,
    ),
);

reported(
  "OKM1532",
  () =>
    hand(
      "alter table notes add constraint notes_owner foreign key (title) references people (id)",
      notesCatalog,
    ),
  () =>
    hand(
      "alter table notes add constraint notes_owner foreign key (title) references people (id) not valid",
      notesCatalog,
    ),
);

reported(
  "OKM1533",
  () =>
    diffCodes(
      table("tasks", { id: t.identity(), n: t.bigint() }),
      table("tasks", { id: t.identity(), n: t.integer() }),
    ),
  () =>
    diffCodes(
      table("tasks", { id: t.identity(), n: t.integer() }),
      table("tasks", { id: t.identity(), n: t.bigint() }),
    ),
);

reported(
  "OKM1535",
  () =>
    hand("alter table notes add constraint notes_title check (length(title) > 0)", notesCatalog),
  () =>
    hand(
      "alter table notes add constraint notes_title check (length(title) > 0) not valid",
      notesCatalog,
    ),
);

reported(
  "OKM1536",
  () =>
    hand(
      "alter table notes add constraint notes_owner foreign key (title) references people (id)",
      notesCatalog,
    ),
  () =>
    hand(
      "alter table notes add constraint notes_owner foreign key (title) references people (id) not valid",
      notesCatalog,
    ),
);

reported(
  "OKM1537",
  () => hand("alter table notes alter column title set not null", notesCatalog),
  () => hand("alter table notes add column extra text", notesCatalog),
);

reported(
  "OKM1538",
  () => diffCodes(tasks(), table("tasks", { id: t.identity(), title: t.integer() })),
  () => diffCodes(tasks(), tasks()),
);

thrown(
  "OKM1601",
  () => {
    assertSignature(
      {
        sql: "select 1",
        kind: "read",
        params: [],
        columns: [{ name: "n", pgType: "integer", nullable: true }],
      },
      {
        sql: "select 1",
        kind: "read",
        params: [],
        columns: [{ name: "n", pgType: "text", nullable: true }],
      },
    );
  },
  () => {
    const column = { name: "n", pgType: "integer", nullable: true };
    assertSignature(
      { sql: "select 1", kind: "read", params: [], columns: [column] },
      { sql: "select 1", kind: "read", params: [], columns: [column] },
    );
  },
);

thrown(
  "OKM1603",
  () => {
    discoverRawCalls([
      {
        path: "src/app.ts",
        text: 'import { raw } from "okmodel/pg";\nraw(db, sql, []);\n',
      },
    ]);
  },
  () => {
    discoverRawCalls([
      {
        path: "src/app.ts",
        text: 'import { raw } from "okmodel/pg";\nraw(db, "select 1", []);\n',
      },
    ]);
  },
);

reported(
  "OKM1605",
  () => staleLockCodes(["kept"], ["kept", "stale"]),
  () => staleLockCodes(["kept"], ["kept"]),
);

thrown(
  "OKM1602",
  async () => {
    class Row {
      id = "";
    }
    const db = connect(pool, {
      schema: schema({
        tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
        tables: [notesTable()],
      }),
    });
    await raw(db.for({ tenantId: TENANT }).notes, Row, "read", "select 1");
  },
  async () => {
    class Row {
      id = "";
    }
    await raw(notesClient().notes, Row, "read", fragment`select ${ident("id")} from notes`);
  },
);

thrown(
  "OKM1701",
  async () => {
    const db = connect(pool, {
      schema: schema({
        tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
        tables: [table("notes", { id: t.text().primaryKey(), title: t.text() })],
      }),
    });
    const root = db as unknown as {
      table(name: string): { find(input: object): Promise<unknown> };
    };
    await root.table("notes").find({ limit: 1 });
  },
  async () => {
    const db = connect(pool, {
      schema: schema({
        tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
        tables: [table("notes", { id: t.text().primaryKey(), title: t.text() })],
      }),
    });
    await db.for({ tenantId: TENANT }).notes.find({ limit: 1 });
  },
);

thrown(
  "OKM1702",
  async () => {
    class Row {
      id = "";
    }
    const db = connect(pool, {
      schema: schema({
        tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
        tables: [table("notes", { id: t.text().primaryKey(), title: t.text() })],
      }),
    });
    const scoped = db.for({ tenantId: TENANT });
    await raw(scoped.notes, Row, "read", fragment`select ${ident("title")} from notes`);
  },
  async () => {
    class Row {
      id = "";
    }
    const db = connect(pool, {
      schema: schema({
        tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
        tables: [table("notes", { id: t.text().primaryKey(), title: t.text() })],
      }),
    });
    const scoped = db.for({ tenantId: TENANT });
    await raw(trusted(scoped, "report"), Row, "read", fragment`select ${ident("id")} from notes`);
  },
);

thrown(
  "OKM1703",
  async () => {
    const db = connect(pool, {
      schema: schema({
        tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
        tables: [table("payments", { id: t.text().primaryKey() }, { unscoped: false })],
      }),
    });
    await db.unscoped("month-end report").payments.find({ limit: 1 });
  },
  async () => {
    const db = connect(pool, {
      schema: schema({
        tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
        tables: [table("payments", { id: t.text().primaryKey() }, { unscoped: false })],
      }),
    });
    await db.for({ tenantId: TENANT }).payments.find({ limit: 1 });
  },
);

thrown(
  "OKM1704",
  async () => {
    const db = connect(pool, {
      schema: schema({
        tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
        tables: [table("notes", { id: t.text().primaryKey(), title: t.text() })],
      }),
    });
    await db.for({ tenantId: TENANT }).notes.update({
      where: { id: "a" },
      set: { tenantId: TENANT } as never,
    });
  },
  async () => {
    const db = connect(pool, {
      schema: schema({
        tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
        tables: [table("notes", { id: t.text().primaryKey(), title: t.text() })],
      }),
    });
    await db.for({ tenantId: TENANT }).notes.update({ where: { id: "a" }, set: { title: "n" } });
  },
);

thrown(
  "OKM1705",
  () => {
    schema({
      tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
      tables: [
        table("tasks", { id: t.text().primaryKey() }),
        table(
          "audit",
          { id: t.text().primaryKey(), taskId: t.uuid().references("tasks") },
          { tenancy: global("audit log") },
        ),
      ],
    });
  },
  () => {
    schema({
      tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
      tables: [
        table("tasks", { id: t.text().primaryKey() }),
        table("audit", { id: t.text().primaryKey() }, { tenancy: global("audit log") }),
      ],
    });
  },
);

thrown(
  "OKM1706",
  () => {
    schema({
      tenancy: columnTenancy({ key: "tenantId", type: "uuid", indexes: false }),
      tables: [
        table(
          "notes",
          { id: t.identity(), title: t.text() },
          { indexes: (columns) => [index(columns.title)] },
        ),
      ],
    });
  },
  () => {
    schema({
      tenancy: columnTenancy({ key: "tenantId", type: "uuid", indexes: false }),
      tables: [table("notes", { id: t.identity(), title: t.text() })],
    });
  },
);

thrown(
  "OKM1924",
  () =>
    schema({
      tables: [
        table(
          "notes",
          { id: t.integer().primaryKey() },
          {
            policies: () => ({
              read: { for: "select", using: true, check: true },
            }),
          },
        ),
      ],
    }).catalog,
  () =>
    schema({
      tables: [
        table(
          "notes",
          { id: t.integer().primaryKey() },
          { policies: () => ({ read: { for: "select", using: true } }) },
        ),
      ],
    }).catalog,
);

const isMember = fn("is_member", {
  arguments: [{ name: "id", type: t.integer() }],
  returns: t.boolean(),
  language: "sql",
  volatility: "stable",
  body: sqlText`select true`,
});

thrown(
  "OKM1938",
  () =>
    schema({
      tables: [
        table(
          "notes",
          { id: t.integer().primaryKey() },
          { policies: () => ({ own: { using: isMember(ident("id")) } }) },
        ),
      ],
    }).catalog,
  () =>
    schema({
      functions: [isMember],
      tables: [
        table(
          "notes",
          { id: t.integer().primaryKey() },
          { policies: () => ({ own: { using: isMember(ident("id")) } }) },
        ),
      ],
    }).catalog,
);

thrown(
  "OKM1925",
  () =>
    schema({
      tables: [
        table(
          "notes",
          { id: t.integer().primaryKey() },
          {
            policies: () => ({
              loop: { using: sqlText`exists (select 1 from "notes")` },
            }),
          },
        ),
      ],
    }).catalog,
  () =>
    schema({
      tables: [
        table(
          "notes",
          { id: t.integer().primaryKey() },
          { policies: () => ({ own: { using: true } }) },
        ),
      ],
    }).catalog,
);

thrown(
  "OKM1709",
  () => {
    sessionSettings({ userId: { name: "user_id", type: "uuid" } });
  },
  () => {
    sessionSettings({ userId: { name: "app.user_id", type: "uuid" } });
  },
);

thrown(
  "OKM1929",
  () => {
    resetRoleResolver();
    sessionSettings(
      { userId: { name: "app.user_id", type: "uuid" } },
      {
        role: "app",
        roles: { migration: { name: "okm_migrate" }, app: { name: "okm_app" } },
      },
    );
  },
  () => {
    bindSessionRoles();
    sessionSettings(
      { userId: { name: "app.user_id", type: "uuid" } },
      {
        role: "app",
        roles: { migration: { name: "okm_migrate" }, app: { name: "okm_app" } },
      },
    );
  },
);

thrown(
  "OKM1810",
  () =>
    schema({
      tables: [table("people", { email: t.citext() })],
      extensions: [extension("pg_trgm")],
    }).catalog,
  () =>
    schema({
      tables: [table("people", { email: t.citext() })],
      extensions: [extension("citext")],
    }).catalog,
);

thrown(
  "OKM1820",
  () => {
    schema({
      casing: "snake",
      tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
      tables: [table("tasks", { id: t.identity(), title: t.text() })],
      views: [
        view("titles", { tables: [] }, (q) =>
          q.sql({
            columns: [{ name: "title", type: t.text() }],
            query: sqlText`select title from tasks`,
          }),
        ),
      ],
    });
  },
  () => {
    schema({
      casing: "snake",
      tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
      tables: [table("tasks", { id: t.identity(), title: t.text() })],
      views: [
        view("titles", { tables: [] }, (q) =>
          q.sql({
            columns: [
              { name: "tenant_id", type: t.uuid() },
              { name: "title", type: t.text() },
            ],
            query: sqlText`select tenant_id, title from tasks`,
          }),
        ),
      ],
    });
  },
);

thrown(
  "OKM1830",
  async () => {
    await notesClient().notes.find({ limit: 1, lock: Lock.update });
  },
  async () => {
    await notesClient().notes.find({ limit: 1 });
  },
);

thrown(
  "OKM1840",
  async () => {
    await notesClient().notes.find({
      limit: 1,
      lock: Lock.update,
      route: "replica",
    } as never);
  },
  async () => {
    await notesClient().notes.find({ limit: 1 });
  },
);

function tableProject(extra: boolean): string {
  const cwd = mkdtempSync(join(tmpdir(), "okm-1024-"));
  const schemaPath = join(repoRoot, "src/dialects/pg/index.ts");
  const configPath = join(repoRoot, "src/tooling/migrate/config.ts");
  writeFileSync(
    join(cwd, "schema.ts"),
    `import { schema, table, t } from ${JSON.stringify(schemaPath)};\nexport const app = schema({ tables: [table("notes", { id: t.identity() })] });\n`,
  );
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    `import { defineConfig } from ${JSON.stringify(configPath)};\nexport default defineConfig({ schema: "./schema.ts", tables: "./tables" });\n`,
  );
  mkdirSync(join(cwd, "tables"));
  writeFileSync(
    join(cwd, extra ? "tables/extra.ts" : "tables/notes.ts"),
    "export const listed = true;\n",
  );
  return cwd;
}

thrown(
  "OKM1862",
  () => {
    refuseDifferentDriver("postgresjs", "pg");
  },
  () => {
    refuseDifferentDriver("pg", "pg");
  },
);

thrown(
  "OKM1863",
  () => {
    refuseMissingDecision(["--driver"]);
  },
  () => {
    refuseMissingDecision([]);
  },
);

thrown(
  "OKM1864",
  () => {
    refuseUserModified(["db/schema.ts"]);
  },
  () => {
    refuseUserModified([]);
  },
);

thrown(
  "OKM1865",
  () => {
    refuseUnsupported("okm init needs a package.json in the project directory.");
  },
  () => {
    refuseUnsupported(undefined);
  },
);

thrown(
  "OKM1866",
  () => {
    refusePlanHash("aaaa", "bbbb");
  },
  () => {
    refusePlanHash("aaaa", "aaaa");
  },
);

thrown(
  "OKM1867",
  () => {
    refuseTenancy("schema");
  },
  () => {
    refuseTenancy("none");
  },
);

function warnDb(rule: string, indexed = false) {
  const comments = table(
    "comments",
    {
      id: t.id({ supplied: true }),
      noteId: t.uuid().references("notes"),
      body: t.text(),
    },
    indexed ? { indexes: (columns) => [index(columns.noteId)] } : {},
  );
  const notes = table(
    "notes",
    { id: t.id({ supplied: true }), title: t.text() },
    { relations: { comments: many("comments", "noteId") } },
  );
  return connect(pool, {
    schema: schema({ tables: [notes, comments] }),
    warnings: warnings({ env: "development", levels: { [rule]: "error" } }),
  });
}

/** One row comes back, and `limits.find` is 1: the read reached its default. */
function limitedDb() {
  return connect(pool, {
    schema: schema({
      tables: [table("notes", { id: t.text().primaryKey(), title: t.text() })],
    }),
    warnings: warnings({
      env: "development",
      levels: { "default-limit-reached": "error" },
    }),
    limits: { find: 1 },
  });
}

thrown(
  "OKM1881",
  () => {
    refuseDrift([{ path: "AGENTS.md", state: "stale" }]);
  },
  () => {
    refuseDrift([{ path: "AGENTS.md", state: "current" }]);
  },
);

thrown(
  "OKM1882",
  () => {
    findBlock("<!-- BEGIN OKMODEL v0.10.0 -->\nOKModel notes\n", "AGENTS.md");
  },
  () => {
    findBlock("<!-- BEGIN OKMODEL v0.10.0 -->\nOKModel notes\n<!-- END OKMODEL -->\n", "AGENTS.md");
  },
);

thrown(
  "OKM1883",
  () => {
    findBlock(
      "<!-- BEGIN OKMODEL v0.10.0 -->\na\n<!-- END OKMODEL -->\n<!-- BEGIN OKMODEL v0.10.0 -->\nb\n<!-- END OKMODEL -->\n",
      "AGENTS.md",
    );
  },
  () => {
    findBlock("<!-- BEGIN OKMODEL v0.10.0 -->\na\n<!-- END OKMODEL -->\n", "AGENTS.md");
  },
);

thrown(
  "OKM1884",
  () => {
    refuseConsent(["AGENTS.md"]);
  },
  () => {
    refuseConsent([]);
  },
);

thrown(
  "OKM1885",
  () => {
    refuseContent("The package has no skills/okmodel directory to copy.");
  },
  () => {
    shippedSkill();
  },
);

thrown(
  "OKM1886",
  () => {
    agentPath(tmpdir(), ".claude/settings.json", new Set(["AGENTS.md"]));
  },
  () => {
    agentPath(tmpdir(), "AGENTS.md", new Set(["AGENTS.md"]));
  },
);

thrown(
  "OKM1887",
  () => {
    refuseChanged("AGENTS.md", "edited by hand\n", "as planned\n");
  },
  () => {
    refuseChanged("AGENTS.md", "as planned\n", "as planned\n");
  },
);

thrown(
  "OKM1888",
  () => {
    withAgentsRecord("[]", { choice: "yes" });
  },
  () => {
    withAgentsRecord("{}", { choice: "yes" });
  },
);

thrown(
  "OKM1891",
  () => {
    refuseAmbiguousConfigs(["packages/api/okmodel.config.ts", "packages/web/okmodel.config.ts"]);
  },
  () => {
    refuseAmbiguousConfigs(["packages/api/okmodel.config.ts"]);
  },
);

thrown(
  "OKM1892",
  () => {
    refuseWorkspaceChoice(["@acme/api (packages/api)", "@acme/web (packages/web)"]);
  },
  () => {
    refuseWorkspaceChoice(["@acme/api (packages/api)"]);
  },
);

thrown(
  "OKM1893",
  () => {
    refuseSharedMigrations(["packages/api", "packages/web"], "packages/web/migrations");
  },
  () => {
    refuseSharedMigrations(["packages/api"], "packages/api/migrations");
  },
);

thrown(
  "OKM1894",
  () => {
    testingObjectConflict("table", "notes");
  },
  () => {
    return "migrate omitted on an empty database";
  },
);

thrown(
  "OKM1895",
  () => {
    parseCli(["build", "--nope"]);
  },
  () => {
    parseCli(["build", "--help"]);
  },
);

thrown(
  "OKM1896",
  () => {
    const error = readOnlyReprint(
      new Error("cannot execute CREATE TABLE in a read-only transaction"),
    );
    if (error !== undefined) throw error;
  },
  () => {
    readOnlyReprint(new Error('column "status" does not exist'));
  },
);

thrown(
  "OKM1897",
  () => {
    refuseUnpulledDrops(["notes.note"]);
  },
  () => {
    refuseUnpulledDrops([]);
  },
);

thrown(
  "OKM1827",
  () => {
    refuseUnprovenMoves([{ from: "public.notes", to: "app.notes" }]);
  },
  () => {
    refuseUnprovenMoves([]);
  },
);

thrown(
  "OKM1898",
  () => {
    refuseDataLoss(["notes.extra"]);
  },
  () => {
    refuseDataLoss([]);
  },
);

thrown(
  "OKM1899",
  () => {
    refuseForeignLedger("appns", "okm_steps", "r", ["id"]);
  },
  () => {
    refuseForeignLedger("appns", "okm_steps", "r", ledgerRequiredColumns("okm_steps") ?? []);
  },
);

thrown(
  "OKM2004",
  async () => {
    await warnDb("deep-offset").notes.find({
      limit: 1,
      offset: 1001,
      orderBy: { id: "asc" },
    });
  },
  async () => {
    await warnDb("deep-offset").notes.page({ limit: 1 });
  },
);

thrown(
  "OKM2005",
  async () => {
    await warnDb("unordered-limit").notes.find({ limit: 1 });
  },
  async () => {
    await warnDb("unordered-limit").notes.find({
      limit: 1,
      orderBy: { id: "asc" },
    });
  },
);

thrown(
  "OKM2007",
  async () => {
    const values = Array.from({ length: 501 }, (_, index) => String(index));
    await warnDb("large-in-list").notes.find({
      where: { title: inList(values) },
      limit: 1,
      orderBy: { id: "asc" },
    });
  },
  async () => {
    await warnDb("large-in-list").notes.find({
      where: { title: inList(["1"]) },
      limit: 1,
      orderBy: { id: "asc" },
    });
  },
);

thrown(
  "OKM2008",
  async () => {
    await warnDb("wide-fan-out").notes.find({
      limit: 101,
      orderBy: { id: "asc" },
      include: { comments: { limit: 100 } },
    });
  },
  async () => {
    await warnDb("wide-fan-out").notes.find({
      limit: 100,
      orderBy: { id: "asc" },
      include: { comments: { limit: 100 } },
    });
  },
);

thrown(
  "OKM2011",
  async () => {
    await limitedDb().notes.find({ orderBy: { id: "asc" } });
  },
  async () => {
    await limitedDb().notes.find({ orderBy: { id: "asc" }, limit: 1 });
  },
);

thrown(
  "OKM2012",
  async () => {
    await warnDb("unindexed-computed-key").notes.find({
      limit: 1,
      orderBy: { id: "asc" },
      computed: { replies: (note) => note.comments.count() },
    });
  },
  async () => {
    await warnDb("unindexed-computed-key", true).notes.find({
      limit: 1,
      orderBy: { id: "asc" },
      computed: { replies: (note) => note.comments.count() },
    });
  },
);

thrown(
  "OKM1903",
  () => {
    const built = schema({
      tables: [
        table(
          "notes",
          { id: t.integer().primaryKey(), title: t.text() },
          {
            indexes: (columns) => [index(columns.title).unique().using("gin")],
          },
        ),
      ],
    });
    assertIndexRules(built.catalog);
  },
  () => {
    schema({
      tables: [
        table(
          "notes",
          { id: t.integer().primaryKey(), title: t.text() },
          { indexes: (columns) => [index(columns.title).unique()] },
        ),
      ],
    });
  },
);

/** Advice codes for a search column over `body`, with `grant` as the reporting role's `grants`. */
function searchCodes(grant: unknown): readonly string[] {
  const docs = table("docs", {
    id: t.integer().primaryKey(),
    body: t.text(),
    search: t
      .tsvector()
      .nullable()
      .generated((c) => sqlText`to_tsvector('english', ${c.body!})`),
  });
  const built = schema({ tables: [docs] });
  const declared = { ...roles, reporting: { name: "okm_read" } };
  const catalog = attachRoles(
    built.catalog,
    declared,
    undefined,
    new Map([["docs", { reporting: grant }]]),
  );
  return adviceCodes({ ...built, catalog }, declared);
}

function adviceCodes(
  built: ReturnType<typeof schema>,
  roles?: Parameters<typeof schemaAdvice>[3],
): readonly string[] {
  return schemaAdvice(built, [], {}, roles).advice.map((item) => item.code);
}

reported(
  "OKM2101",
  () =>
    adviceCodes(
      schema({
        tables: [
          table("users", { id: t.identity() }),
          table("posts", {
            id: t.identity(),
            authorId: t.bigint().references("users"),
          }),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table("users", { id: t.identity() }),
          table(
            "posts",
            { id: t.identity(), authorId: t.bigint().references("users") },
            { indexes: (columns) => [index(columns.authorId)] },
          ),
        ],
      }),
    ),
);

reported(
  "OKM2102",
  () => adviceCodes(schema({ tables: [table("events", { name: t.text() })] })),
  () =>
    adviceCodes(
      schema({
        tables: [table("events", { id: t.identity(), name: t.text() })],
      }),
    ),
);

reported(
  "OKM2103",
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "tasks",
            { id: t.identity(), status: t.text() },
            { presets: { pending: (q) => q.where({ status: "pending" }) } },
          ),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "tasks",
            { id: t.identity(), status: t.text() },
            {
              presets: { pending: (q) => q.where({ status: "pending" }) },
              indexes: (columns) => [index(columns.status)],
            },
          ),
        ],
      }),
    ),
);

thrown(
  "OKM1910",
  () => normalizeRoles({ migration: { name: "" }, app: { name: "app" } }),
  () => normalizeRoles({ migration: { name: "okm" }, app: { name: "app" } }),
);

thrown(
  "OKM1912",
  () =>
    generateRoles(
      {
        schema: "schema.ts",
        roles: { migration: { name: "m" }, app: { name: "a" } },
      },
      { json: true },
      true,
      ".",
    ),
  () =>
    generateRoles(
      {
        schema: "schema.ts",
        roles: { migration: { name: "m" }, app: { name: "a" } },
      },
      {},
      true,
      ".",
    ),
);

reported(
  "OKM2104",
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.identity(), email: t.text() },
            {
              indexes: (columns) => [
                index(columns.email).name("notes_email_a"),
                index(columns.email).name("notes_email_b"),
              ],
            },
          ),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.identity(), email: t.text() },
            { indexes: (columns) => [index(columns.email)] },
          ),
        ],
      }),
    ),
);

reported(
  "OKM2105",
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.identity(), email: t.text(), name: t.text() },
            {
              indexes: (columns) => [
                index(columns.email).name("notes_email_short"),
                index(columns.email, columns.name).name("notes_email_name"),
              ],
            },
          ),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.identity(), email: t.text(), name: t.text() },
            { indexes: (columns) => [index(columns.email, columns.name)] },
          ),
        ],
      }),
    ),
);

reported(
  "OKM2106",
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "tasks",
            { id: t.identity(), status: t.text() },
            {
              presets: { pending: (q) => q.where({ status: "pending" }) },
              indexes: (columns) => [index(columns.status).where({ status: "pending" })],
            },
          ),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "tasks",
            { id: t.identity(), status: t.text() },
            {
              indexes: (columns) => [index(columns.status).where({ status: "pending" })],
            },
          ),
        ],
      }),
    ),
);

reported(
  "OKM2107",
  () => unmanagedLines(false),
  () => unmanagedLines(true),
);

function unmanagedLines(declared: boolean): readonly string[] {
  const author = schema({
    tables: [
      table("notes", { id: t.integer().primaryKey() }, declared ? { comment: "from the dba" } : {}),
    ],
  }).catalog;
  const live = {
    ...author,
    objects: author.objects.map((object) =>
      object.kind === "table" ? { ...object, comment: "from the dba" } : object,
    ),
  };
  const lines = unmanagedComments(live, author, schema({ tables: [] }).catalog).information;
  return lines.some((line) => line.startsWith("OKM2107")) ? ["OKM2107"] : [];
}

thrown(
  "OKM1920",
  () => {
    const built = schema({
      tables: [
        table("stats", {
          total: t
            .integer()
            .generated(() => sqlText`1`, { stored: false })
            .primaryKey(),
        }),
      ],
    });
    planMigration({
      before: schema({ tables: [] }).catalog,
      after: built.catalog,
      name: "virtual",
    });
  },
  () => {
    schema({
      tables: [table("stats", { total: t.integer().generated(() => sqlText`1`) })],
    });
  },
);

thrown(
  "OKM1921",
  () => {
    const built = schema({
      tables: [
        table("users", { id: t.integer().primaryKey(), email: t.text() }),
        table("posts", {
          id: t.integer().primaryKey(),
          email: t.text().references("users", { columns: ["email"] }),
        }),
      ],
    });
    planMigration({
      before: schema({ tables: [] }).catalog,
      after: built.catalog,
      name: "target",
    });
  },
  () => {
    schema({
      tables: [
        table("users", { id: t.integer().primaryKey() }),
        table("posts", {
          id: t.integer().primaryKey(),
          authorId: t.integer().references("users"),
        }),
      ],
    });
  },
);

thrown(
  "OKM1927",
  () => {
    const before = schema({
      tables: [
        table(
          "stats",
          {
            n: t.integer(),
            total: t.integer().generated(() => sqlText`n + 1`),
          },
          { indexes: (columns) => [index(columns.total)] },
        ),
      ],
    });
    const after = schema({
      tables: [
        table(
          "stats",
          {
            n: t.integer(),
            total: t.integer().generated(() => sqlText`n + 1`, { stored: false }),
          },
          { indexes: (columns) => [index(columns.total)] },
        ),
      ],
    });
    planMigration({
      before: before.catalog,
      after: after.catalog,
      name: "swap",
    });
  },
  () => {
    const before = schema({
      tables: [
        table("stats", {
          n: t.integer(),
          total: t.integer().generated(() => sqlText`n + 1`),
        }),
      ],
    });
    const after = schema({
      tables: [
        table("stats", {
          n: t.integer(),
          total: t.integer().generated(() => sqlText`n + 1`, { stored: false }),
        }),
      ],
    });
    planMigration({
      before: before.catalog,
      after: after.catalog,
      name: "swap",
      confirmTypeChanges: true,
    });
  },
);

thrown(
  "OKM1928",
  () => {
    const before = schema({
      tables: [
        table("stats", {
          n: t.integer(),
          total: t.integer().generated(() => sqlText`n + 1`, { stored: false }),
        }),
      ],
    });
    const after = schema({
      tables: [table("stats", { n: t.integer(), total: t.integer() })],
    });
    planMigration({
      before: before.catalog,
      after: after.catalog,
      name: "plain",
    });
  },
  () => {
    const before = schema({
      tables: [
        table("stats", {
          n: t.integer(),
          total: t.integer().generated(() => sqlText`n + 1`, { stored: false }),
        }),
      ],
    });
    const after = schema({
      tables: [table("stats", { n: t.integer(), total: t.integer() })],
    });
    planMigration({
      before: before.catalog,
      after: after.catalog,
      name: "plain",
      columnFills: [{ table: "stats", column: "total", expression: "n + 1" }],
    });
  },
);

thrown(
  "OKM1922",
  () => refuseGeneratedProbe(3, "the check on a virtual generated column"),
  () => refuseGeneratedProbe(0, "the check on a virtual generated column"),
);

reported(
  "OKM2108",
  () =>
    adviceCodes(
      schema({
        tables: [
          table("users", { org: t.integer(), id: t.integer() }, { primaryKey: ["org", "id"] }),
          table(
            "posts",
            { org: t.integer().nullable(), id: t.integer() },
            {
              foreignKeys: () => ({
                posts_user: {
                  columns: ["org", "id"],
                  references: { table: "users", columns: ["org", "id"] },
                },
              }),
            },
          ),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table("users", { org: t.integer(), id: t.integer() }, { primaryKey: ["org", "id"] }),
          table(
            "posts",
            { org: t.integer(), id: t.integer() },
            {
              foreignKeys: () => ({
                posts_user: {
                  columns: ["org", "id"],
                  references: { table: "users", columns: ["org", "id"] },
                  match: "full",
                },
              }),
            },
          ),
        ],
      }),
    ),
);

const roles = {
  migration: { name: "okm_migration" },
  app: { name: "okm_app" },
};

reported(
  "OKM2110",
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey(), ownerId: t.uuid() },
            {
              policies: () => ({
                own: {
                  using: { ownerId: "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d" },
                },
              }),
            },
          ),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey(), ownerId: t.uuid() },
            {
              indexes: (columns) => [index(columns.ownerId)],
              policies: () => ({
                own: {
                  using: { ownerId: "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d" },
                },
              }),
            },
          ),
        ],
      }),
    ),
);

reported(
  "OKM2111",
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey() },
            {
              policies: () => ({
                own: { using: sqlText`current_setting('app.user_id', true)` },
              }),
            },
          ),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey() },
            {
              policies: () => ({
                own: {
                  using: sqlText`(select current_setting('app.user_id', true))`,
                },
              }),
            },
          ),
        ],
      }),
    ),
);

reported(
  "OKM2112",
  () =>
    adviceCodes(
      schema({
        tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
        tables: [table("notes", { id: t.integer().primaryKey() })],
        functions: [
          fn("read_notes", {
            returns: t.integer(),
            language: "sql",
            security: "definer",
            searchPath: "public",
            body: sqlText`select 1 from "notes"`,
          }),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
        tables: [table("notes", { id: t.integer().primaryKey() })],
        functions: [
          fn("read_notes", {
            returns: t.integer(),
            language: "sql",
            security: "definer",
            searchPath: "public",
            body: sqlText`select 1`,
          }),
        ],
      }),
    ),
);

reported(
  "OKM2113",
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey() },
            { policies: () => ({ own: { using: true } }) },
          ),
        ],
      }),
      {
        ...roles,
        app: { name: "okm_app", bypassRls: "the owner reads every row" },
      },
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey() },
            { policies: () => ({ own: { using: true } }) },
          ),
        ],
      }),
      roles,
    ),
);

reported(
  "OKM2114",
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey() },
            { policies: () => ({ own: { to: "ghost", using: true } }) },
          ),
        ],
      }),
      roles,
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey() },
            { policies: () => ({ own: { using: true } }) },
          ),
        ],
      }),
      roles,
    ),
);

reported(
  "OKM2135",
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey() },
            { policies: () => ({ own: { to: "app", using: true } }) },
          ),
        ],
      }),
      { ...roles, reporting: { name: "okm_read" } },
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey() },
            { policies: () => ({ own: { to: ["app", "reporting"], using: true } }) },
          ),
        ],
      }),
      { ...roles, reporting: { name: "okm_read" } },
    ),
);

function lookupCodes(select: readonly string[] | undefined): readonly string[] {
  const built = schema({
    tables: [
      table("other", { k: t.integer() }),
      table(
        "notes",
        { id: t.integer().primaryKey() },
        {
          policies: () => ({
            own: {
              to: ["app", "reporting"],
              using: sqlText`exists (select 1 from other o where o.k = id)`,
            },
          }),
        },
      ),
    ],
  });
  const declared = { ...roles, reporting: { name: "okm_read" } };
  const grants = { app: "write", ...(select !== undefined && { reporting: { select } }) };
  const catalog = attachRoles(built.catalog, declared, undefined, new Map([["other", grants]]));
  return adviceCodes({ ...built, catalog }, declared);
}

reported(
  "OKM2136",
  () => lookupCodes(undefined),
  () => lookupCodes(["k"]),
);

reported(
  "OKM2133",
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "runs",
            { id: t.integer().primaryKey() },
            { grants: { app: "write", console: [] } },
          ),
        ],
      }),
      {
        ...roles,
        console: { name: "okm_console", memberOf: ["app"] },
      },
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "runs",
            { id: t.integer().primaryKey() },
            { grants: { app: "write", console: [] } },
          ),
        ],
      }),
      {
        ...roles,
        console: { name: "okm_console", memberOf: [{ role: "app", inherit: false }] },
      },
    ),
);

reported(
  "OKM2134",
  () => searchCodes({ select: ["id"] }),
  () => searchCodes("read"),
);

reported(
  "OKM2137",
  () =>
    adviceCodes(
      schema({
        tables: [
          table("cards", {
            id: t.integer().primaryKey(),
            number: t.text().hidden(),
            copy: t.text().generated((c) => sqlText`upper(${c.number!})`),
          }),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table("cards", {
            id: t.integer().primaryKey(),
            number: t.text().hidden(),
            copy: t
              .text()
              .hidden()
              .generated((c) => sqlText`upper(${c.number!})`),
          }),
        ],
      }),
    ),
);

reported(
  "OKM2115",
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey() },
            { rls: false, policies: () => ({ own: { using: true } }) },
          ),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey() },
            { rls: true, policies: () => ({ own: { using: true } }) },
          ),
        ],
      }),
    ),
);

reported(
  "OKM2116",
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey() },
            {
              policies: () => ({
                edit: { for: "update", using: true, check: true },
              }),
            },
          ),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey() },
            {
              policies: () => ({
                read: { for: "select", using: true },
                edit: { for: "update", using: true, check: true },
              }),
            },
          ),
        ],
      }),
    ),
);

reported(
  "OKM2117",
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey() },
            {
              policies: () => ({
                open: { using: true },
                tight: { as: "restrictive", for: "select", using: true },
              }),
            },
          ),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tables: [
          table(
            "notes",
            { id: t.integer().primaryKey() },
            { policies: () => ({ open: { using: true } }) },
          ),
        ],
      }),
    ),
);

reported(
  "OKM2125",
  () =>
    adviceCodes(
      schema({
        tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
        tables: [table("notes", { id: t.integer().primaryKey() })],
        functions: [
          fn("close_notes", {
            kind: "procedure",
            security: "definer",
            searchPath: "public",
            language: "plpgsql",
            dependsOn: [],
            body: sqlText`begin update notes set id = id; end`,
          }),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
        tables: [table("notes", { id: t.integer().primaryKey() })],
        functions: [
          fn("close_notes", {
            kind: "procedure",
            language: "plpgsql",
            dependsOn: [],
            body: sqlText`begin null; end`,
          }),
        ],
      }),
    ),
);

reported(
  "OKM2126",
  () =>
    adviceCodes(
      schema({
        tables: [],
        functions: [
          fn("save_batch", {
            kind: "procedure",
            commits: true,
            language: "plpgsql",
            dependsOn: [],
            body: sqlText`begin exception when others then commit; end`,
          }),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tables: [],
        functions: [
          fn("save_batch", {
            kind: "procedure",
            commits: true,
            language: "plpgsql",
            dependsOn: [],
            body: sqlText`begin commit; end`,
          }),
        ],
      }),
    ),
);

reported(
  "OKM2127",
  () =>
    adviceCodes(
      schema({
        tables: [],
        functions: [
          fn("refuse", {
            kind: "procedure",
            language: "plpgsql",
            dependsOn: [],
            body: sqlText`begin raise exception 'closed' using errcode = 'C0001'; end`,
          }),
        ],
      }),
    ),
  () =>
    adviceCodes(
      schema({
        tables: [],
        functions: [
          fn("refuse", {
            kind: "procedure",
            language: "plpgsql",
            dependsOn: [],
            raises: { closed: "C0001" },
            body: sqlText`begin raise exception 'closed' using errcode = 'C0001'; end`,
          }),
        ],
      }),
    ),
);

thrown(
  "OKM1930",
  () => {
    pgvector().vector(16001);
  },
  () => {
    pgvector().vector(1536);
  },
);

thrown(
  "OKM2208",
  () => {
    refuseHnswMemory(
      "53100",
      'create index "docs_embedding_idx" using hnsw ("embedding" vector_cosine_ops)',
    );
  },
  () => {
    refuseHnswMemory("53100", 'create index "docs_id_idx" using btree ("id")');
  },
);

const fleetFiles = [
  { id: "0001_expand", catalogHash: "a", steps: [{ class: "expand" }] },
  { id: "0002_contract", catalogHash: "b", steps: [{ class: "contract" }] },
] as unknown as StoredMigration[];

thrown(
  "OKM2211",
  () =>
    assertContractGate(
      fleetFiles,
      [{ name: "acme", state: "behind", pending: ["0001_expand:0"] }],
      false,
    ),
  () => assertContractGate(fleetFiles, [{ name: "acme", state: "current", pending: [] }], false),
);

thrown(
  "OKM1933",
  () =>
    assertFleetHead(
      "acme",
      { migrationId: "0001_init", catalogHash: "a" },
      { migrationId: "0002_next", catalogHash: "b" },
    ),
  () =>
    assertFleetHead(
      "acme",
      { migrationId: "0001_init", catalogHash: "a" },
      { migrationId: "0001_init", catalogHash: "a" },
    ),
);

function withColumn(
  source: Catalog,
  name: string,
  patch: Partial<ColumnObject["definition"]>,
): Catalog {
  return {
    ...source,
    objects: source.objects.map((object) => {
      if (object.kind !== "column" || object.identity.name !== name) return object;
      return { ...object, definition: { ...object.definition, ...patch } };
    }),
  };
}
