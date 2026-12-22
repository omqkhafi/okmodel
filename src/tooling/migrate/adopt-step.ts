/**
 * `okm migrate resolve <step> applied` for a step that never ran.
 *
 * A database that already has the DDL adopts it: the step is recorded in `okm_history` and no
 * statement runs. A step with a probe is proven by that probe. Any other DDL step is proven by the
 * live database matching the catalog the migration stores, the comparison `baseline` makes. A
 * backfill or a raw statement has nothing the catalog can show, so it needs `--allow-unverified`.
 * Steps are recorded in order, so history never has a gap.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parseCatalog, startupCatalog } from "../../contracts/catalog/document.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import type { DriverConnection } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import type { RolesInput } from "../../dialects/pg/role/index.js";
import { errorDoc } from "../errors/registry.js";
import { attachCliDetail } from "../errors/shape.js";
import { untrustedText } from "../untrusted.js";
import { ensureMigrationTables } from "./apply.js";
import { compareLive } from "./baseline.js";
import { loadHeadSnapshot, type StoredMigration } from "./files.js";
import { ledgerExists, ledgerTables } from "./ledger.js";
import { postgresStepEngine } from "./pg-probe.js";
import type { PlanStep } from "./plan.js";
import { expandProvisioned } from "./snapshot.js";
import { postgresStepJournal } from "./step-journal.js";
import { stepId, type CommittedStep } from "./step-engine.js";

/** What the proof and the record need. */
export type AdoptRequest = {
  readonly url: string;
  readonly schema: string;
  readonly directory: string;
  readonly migrations: readonly StoredMigration[];
  readonly step: CommittedStep;
  readonly planStep: PlanStep;
  readonly acceptUnverified: boolean;
  readonly roles?: RolesInput;
};

/**
 * Proves a step that never ran is already in the database, and records it.
 *
 * Nothing is written when the step is refused, including the ledger tables.
 *
 * @param connection - Locked connection
 * @param request - The step, its migrations, and the target
 */
export async function adoptStep(
  connection: DriverConnection,
  request: AdoptRequest,
): Promise<void> {
  await assertNext(connection, request);
  await prove(connection, request);
  await ensureMigrationTables((sql) => connection.execute(sql), request.schema);
  await postgresStepJournal(connection, request.schema).complete(request.step);
}

/** Refuses a step history already has, and a step whose earlier steps it does not have. */
async function assertNext(connection: DriverConnection, request: AdoptRequest): Promise<void> {
  const { migrationId, stepIndex } = request.step;
  const done = new Set<string>();
  const ids: string[] = [];
  const history = ledgerTables(request.schema).history;
  const present = await connection.execute(`select ${ledgerExists(history)}`);
  if (String(present.rows[0]?.[0]).startsWith("t")) {
    const rows = await connection.execute(`select migration_id, step_index::text from ${history}`);
    for (const row of rows.rows) {
      done.add(stepId(String(row[0]), Number(row[1])));
      ids.push(String(row[0]));
    }
  }
  const recorded = expandProvisioned(request.migrations, done, ids);
  const id = stepId(migrationId, stepIndex);
  if (recorded.has(id)) {
    throw new OkmError("invalid", `Step ${id} is already recorded.`, {
      fix: { summary: "okm migrate status lists what is pending." },
    });
  }
  for (const migration of request.migrations) {
    const count = migration.id === migrationId ? stepIndex : migration.steps.length;
    for (let index = 0; index < count; index += 1) {
      const earlier = stepId(migration.id, index);
      if (recorded.has(earlier)) continue;
      throw new OkmError("invalid", `Step ${id} comes after ${earlier}, which is not recorded.`, {
        fix: { summary: `Apply or resolve ${earlier} first. Steps are recorded in order.` },
      });
    }
    if (migration.id === migrationId) return;
  }
}

async function prove(connection: DriverConnection, request: AdoptRequest): Promise<void> {
  const { step, planStep } = request;
  const id = stepId(step.migrationId, step.stepIndex);
  const engine = postgresStepEngine(
    connection,
    {
      kind: step.kind,
      sql: step.sql,
      ...(planStep.probe !== undefined ? { probe: planStep.probe } : {}),
    },
    () => Promise.resolve(),
  );
  if (engine.probed) {
    const result = await engine.probe();
    if (result === "applied") return;
    throw notApplied(id, `Step ${id} probe ${result}.`);
  }
  if (
    planStep.kind === undefined ||
    planStep.kind === "raw-sql" ||
    planStep.backfill !== undefined
  ) {
    if (request.acceptUnverified) return;
    throw new OkmError("OKM1555", `Step ${id} has no probe.`, {
      fix: { summary: errorDoc("OKM1555")?.fix ?? "Inspect the step and try again." },
    });
  }
  const differences = await compareStep(request);
  if (differences.length === 0) return;
  throw attachCliDetail(
    notApplied(
      id,
      `Step ${id} is not in the database. It differs from migration ${step.migrationId}:\n${differences.join("\n")}`,
    ),
    { detail: untrustedText(differences.join("\n"), "user.query") },
  );
}

function notApplied(id: string, message: string): OkmError {
  return new OkmError("OKM1554", message, {
    fix: { summary: errorDoc("OKM1554")?.fix ?? `Finish step ${id} in the database.` },
  });
}

/**
 * Statements that would take the live database to the migration's catalog.
 *
 * An object only a later migration names is left alone, because the database may already hold that
 * migration too. An object the earlier catalog had and this one does not is still a difference.
 */
async function compareStep(request: AdoptRequest): Promise<readonly string[]> {
  const index = request.migrations.findIndex((item) => item.id === request.step.migrationId);
  const read = (id: string) =>
    startupCatalog(
      parseCatalog(readFileSync(join(request.directory, `${id}.catalog.json`), "utf8")),
    );
  const model = read(request.step.migrationId);
  const previousId = request.migrations[index - 1]?.id;
  const previous = new Set(
    (previousId === undefined ? [] : read(previousId).objects).map((object) =>
      identityKey(object.identity),
    ),
  );
  const current = new Set(model.objects.map((object) => identityKey(object.identity)));
  const later = new Set(
    (loadHeadSnapshot(request.directory)?.catalog.objects ?? [])
      .map((object) => identityKey(object.identity))
      .filter((key) => !current.has(key) && !previous.has(key)),
  );
  const compared = await compareLive(request.url, model, request.schema, request.roles, {
    previous,
    later,
  });
  return compared.mismatch;
}
