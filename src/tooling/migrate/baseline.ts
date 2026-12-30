/**
 * `okm migrate baseline` records the head snapshot as applied history on an
 * existing database without running schema changes (D299).
 *
 * The live catalog is introspected and planned against the head. A difference
 * on managed objects is refused. Objects the model does not name are reported
 * as unmanaged and are left alone. The write is only `okm_meta` and
 * `okm_history`. A protected target needs `--allow-protected` (history-repair).
 */

import postgres from "postgres";

import { withDeclaredRoutines } from "./routine-names.js";
import { open } from "../../adapters/pg/postgresjs.js";
import { modelCatalog } from "../../contracts/catalog/document.js";
import { identityKey, identityLabel } from "../../contracts/catalog/identity.js";
import type { Catalog, CatalogObject } from "../../contracts/catalog/types.js";
import type { DriverConnection } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import { asMigrationRole, writeAsMigrationRole } from "./as-role.js";
import { attachCliDetail } from "../errors/shape.js";
import { untrustedText } from "../untrusted.js";
import { createSchemaIfMissing } from "../../dialects/pg/create-schema.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { introspectNamespaces } from "../../dialects/pg/introspect.js";
import { invalidIndexLines, invalidIndexReport } from "./invalid-index.js";
import { catalogNamespaces, outsideSchemas } from "./namespaces.js";
import { sealViews } from "../../dialects/pg/view/scratch.js";
import type { RolesInput } from "../../dialects/pg/role/index.js";
import { ensureMigrationTables, enterCatalogSchema } from "./apply.js";
import {
  grantMetaReaders,
  ledgerExists,
  ledgerTables,
  otherMetaReaders,
  declaredTablesOf,
  readDeclaredTables,
  recordHead,
  writeDeclaredTables,
} from "./ledger.js";
import { driverLock, LOCK_COMMAND, lockDatabase, unlockDatabase } from "./database-lock.js";
import { driverUrl } from "./driver-url.js";
import {
  catalogQuery,
  liveIntrospectOptions,
  sealStoredChecks,
  sealTriggerWhens,
  unmanagedComments,
} from "./drift.js";
import { catalogNamespace } from "./export.js";
import { loadHeadSnapshot } from "./files.js";
import { finishQuiet, sessionFailure } from "./lost.js";
import { omitManagedObjects } from "./managed.js";
import { projectContext, projectPath, type ProjectContext } from "./paths.js";
import { formatPlan, planMigration } from "./plan.js";
import { assertTargetPolicy, selectTarget, type InvokeFlags } from "./policy.js";
import { refusePooler } from "./pooler.js";
import { resolvePooler } from "./pooler-probe.js";
import { headTenancy, loadConfig } from "./project.js";
import { baselineMark } from "./snapshot.js";
import { omitNamesakes } from "./namesakes.js";
import { writeTenancyRecord } from "./tenancy-record.js";

/** One object present in the database and absent from the model. */
export type BaselineUnmanaged = {
  readonly kind: CatalogObject["kind"];
  readonly name: string;
};

/** Outcome of {@link baselineProject} / {@link baseline}. */
export type BaselineReport = {
  readonly target: string;
  /** History id that was or would be written (`baselined@<id>`). */
  readonly migrationId: string;
  readonly catalogHash: string;
  readonly status: "baselined" | "already-baselined" | "dry-run";
  readonly unmanaged: readonly BaselineUnmanaged[];
};

/** Flags {@link baselineProject} reads beyond the shared invoke set. */
export type BaselineFlags = InvokeFlags & {
  readonly dryRun?: boolean;
  readonly json?: boolean;
};

/**
 * Runs `okm migrate baseline` for the selected target.
 *
 * @param project - Project directory or context (supports `--config`)
 * @param flags - Target, protection, pooler, dry-run, and json
 * @returns Text for stdout, including the trailing newline
 */
export async function baselineProject(
  project: string | ProjectContext,
  flags: BaselineFlags,
): Promise<string> {
  const report = await runBaseline(project, flags);
  if (flags.json === true) return `${JSON.stringify(reportJson(report), null, 2)}\n`;
  return formatBaseline(report);
}

/**
 * Baselines the selected target and returns the report.
 *
 * @param project - Project directory or context (supports `--config`)
 * @param flags - Target, protection, pooler, and dry-run
 * @returns What was or would be written
 */
export async function runBaseline(
  project: string | ProjectContext,
  flags: BaselineFlags,
): Promise<BaselineReport> {
  const { cwd } = typeof project === "string" ? projectContext(project) : project;
  const config = await loadConfig(project);
  const target = selectTarget(config, flags.target);
  assertTargetPolicy(target, "history-repair", flags.allowProtected);
  const allowPooler = flags.allowPooler || config.allowPooler === true;
  refusePooler(await resolvePooler(target.url, allowPooler), allowPooler);
  const directory = projectPath(cwd, config.migrations ?? "migrations");
  const head = loadHeadSnapshot(directory);
  if (head === undefined) {
    throw new OkmError("invalid", "There is no head snapshot to baseline.", {
      fix: { summary: "Run okm generate so the project has a migration and catalog snapshot." },
    });
  }
  const mark = baselineMark(head.id);
  const catalogHash = head.catalogHash;
  const model = modelCatalog(head.catalog);
  const tenancy = await headTenancy(cwd, config, catalogHash);
  const namespace = catalogNamespace(config);
  const url = driverUrl(target.url, LOCK_COMMAND.baseline);
  const pool = open({
    url,
    max: 1,
    ...(namespace === "public" ? {} : { searchPath: namespace }),
  });
  if (pool.reserve === undefined) {
    await pool.close();
    throw new OkmError("invalid", "The driver cannot reserve a connection.", {
      fix: { summary: "Baseline needs a driver with interactive transactions." },
    });
  }
  const connection = await pool.reserve();
  const write = (work: () => Promise<void>): Promise<void> =>
    writeAsMigrationRole((sql) => connection.execute(sql), config.roles?.migration.name, work);
  let locked = false;
  try {
    await enterCatalogSchema(connection, namespace);
    await lockDatabase(driverLock(connection));
    locked = true;
    const existing = await asMigrationRole(
      (sql) => connection.execute(sql),
      config.roles?.migration.name,
      () => readExisting(connection, namespace),
    );
    if (existing !== undefined) {
      if (existing.migrationId === mark && existing.catalogHash === catalogHash) {
        const unmanaged = await listUnmanaged(url, model, namespace, config.roles);
        if (flags.dryRun !== true) {
          await write(async () => {
            await writeDeclaredTables(
              recorder(connection),
              ledgerTables(namespace).meta,
              declaredTablesOf(head.catalog),
            );
            if (tenancy !== undefined) {
              await writeTenancyRecord(recorder(connection), namespace, tenancy);
            }
          });
        }
        return {
          target: target.name,
          migrationId: mark,
          catalogHash,
          status: "already-baselined",
          unmanaged,
        };
      }
      throw attachCliDetail(
        new OkmError(
          "OKM1857",
          `Target ${target.name} already has OKModel history (${existing.migrationId}).`,
          {
            kind: "forbidden",
            fix: {
              summary:
                "Baseline is for a database with no OKModel history. Use okm migrate status, or point at another target.",
            },
          },
        ),
        { detail: untrustedText(existing.migrationId, "db.object-name") },
      );
    }
    const compared = await compareLive(url, model, namespace, config.roles);
    if (compared.mismatch.length > 0) {
      throw attachCliDetail(
        new OkmError(
          "OKM1858",
          `Target ${target.name} does not match the model snapshot.\n${compared.mismatch.join("\n")}`,
          {
            fix: {
              summary:
                "Change the schema or the database until they match, then run okm migrate baseline again.",
            },
          },
        ),
        { detail: untrustedText(compared.mismatch.join("\n"), "user.query") },
      );
    }
    const report: BaselineReport = {
      target: target.name,
      migrationId: mark,
      catalogHash,
      status: flags.dryRun === true ? "dry-run" : "baselined",
      unmanaged: compared.unmanaged,
    };
    if (flags.dryRun === true) return report;
    const ledger = ledgerTables(namespace);
    await write(async () => {
      await ensureMigrationTables((sql) => connection.execute(sql), namespace);
      await connection.execute(
        `insert into ${ledger.history} (migration_id, step_index, class, catalog_hash) values ($1, 0, 'expand', $2)`,
        [mark, catalogHash],
      );
      await recordHead(recorder(connection), ledger.meta, {
        catalogHash,
        migrationId: mark,
        tables: declaredTablesOf(head.catalog),
      });
      if (tenancy !== undefined) {
        await writeTenancyRecord(recorder(connection), namespace, tenancy);
      }
      await grantMetaReaders(
        connection,
        config.roles?.app.name,
        otherMetaReaders(config.roles),
        {},
        namespace,
      );
    });
    return report;
  } catch (error) {
    throw sessionFailure(error) ?? error;
  } finally {
    if (locked) {
      await finishQuiet(() => unlockDatabase(driverLock(connection)));
    }
    await finishQuiet(() => connection.release());
    await finishQuiet(() => pool.close());
  }
}

/**
 * Formats a baseline report for humans.
 *
 * @param report - Result of a baseline run
 * @returns Text including the trailing newline
 */
export function formatBaseline(report: BaselineReport): string {
  const lines = [`target ${report.target}`];
  if (report.status === "already-baselined") {
    lines.push(`already baselined ${report.migrationId}`);
  } else if (report.status === "dry-run") {
    lines.push(`would baseline ${report.migrationId}`);
    lines.push(`catalog ${report.catalogHash}`);
  } else {
    lines.push(`baselined ${report.migrationId}`);
    lines.push(`catalog ${report.catalogHash}`);
  }
  if (report.unmanaged.length > 0) {
    lines.push("unmanaged");
    for (const item of report.unmanaged) {
      lines.push(`${item.kind}\t${item.name}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function reportJson(report: BaselineReport): Record<string, unknown> {
  return {
    target: report.target,
    migrationId: report.migrationId,
    catalogHash: report.catalogHash,
    status: report.status,
    unmanaged: report.unmanaged.map((item) => ({
      kind: item.kind,
      name: untrustedText(item.name, "db.object-name"),
    })),
  };
}

/**
 * What would take the live database to `model`, and what the model does not name.
 *
 * @param url - Driver URL
 * @param model - Catalog to compare against
 * @param namespace - Catalog schema
 * @param roles - The `roles` config
 * @param history - Identity keys that change what counts as unmanaged. A key in `previous` that
 * the model dropped is still a difference. A key in `later` belongs to a later migration and is
 * left alone
 * @returns The unmanaged objects and the plan lines of each difference
 */
export async function compareLive(
  url: string,
  model: Catalog,
  namespace: string,
  roles: RolesInput | undefined,
  history?: { readonly previous: ReadonlySet<string>; readonly later: ReadonlySet<string> },
): Promise<{
  readonly unmanaged: readonly BaselineUnmanaged[];
  readonly mismatch: readonly string[];
}> {
  const sql = postgres(url, {
    max: 1,
    connect_timeout: 5,
    idle_timeout: 1,
    onnotice: () => {},
    ...(namespace !== "public" ? { connection: { search_path: namespace } } : {}),
  });
  try {
    if (namespace !== "public") {
      await sql.unsafe(createSchemaIfMissing(namespace));
      await sql.unsafe(`set search_path to ${quoteIdent(namespace)}`);
    }
    const runner = catalogQuery(sql);
    const asRole = <T>(work: () => Promise<T>): Promise<T> =>
      asMigrationRole((text) => sql.unsafe(text), roles?.migration.name, work);
    const authorOnServer = await asRole(async () =>
      sealTriggerWhens(
        runner,
        await sealStoredChecks(runner, await sealViews(runner, model, namespace)),
      ),
    );
    const found = omitNamesakes(
      withDeclaredRoutines(
        await introspectNamespaces(
          runner,
          namespace,
          namespace,
          liveIntrospectOptions(roles, model),
          outsideSchemas(model, namespace),
        ),
        model,
      ),
      model,
      await asRole(() => readDeclaredTables((text) => sql.unsafe(text), namespace)),
    );
    const live = omitManagedObjects(found.live);
    const modelKeys = new Set(authorOnServer.objects.map((object) => identityKey(object.identity)));
    const unmanagedObjects = live.objects.filter((object) => {
      const key = identityKey(object.identity);
      if (history?.later.has(key) === true) return true;
      return !modelKeys.has(key) && history?.previous.has(key) !== true && isUnmanagedKind(object);
    });
    const unmanagedKeys = new Set(unmanagedObjects.map((object) => identityKey(object.identity)));
    const managedLive: Catalog = {
      version: live.version,
      objects: live.objects.filter((object) => {
        const key = identityKey(object.identity);
        if (unmanagedKeys.has(key)) return false;
        return !childOfUnmanaged(object, unmanagedKeys);
      }),
    };
    const invalid = invalidIndexLines(
      await invalidIndexReport(runner, catalogNamespaces(model, namespace)),
    );
    const sealedLive = await sealStoredChecks(runner, managedLive);
    // A comment the model did not record is unmanaged (D345).
    const plan = planMigration({
      before: unmanagedComments(sealedLive, authorOnServer, model).catalog,
      after: authorOnServer,
      name: "baseline",
      schema: namespace,
      placed: true,
    });
    const unmanaged = [
      ...found.left.map((name) => ({ kind: "table" as const, name: `table ${name}` })),
      ...unmanagedObjects.map((object) => ({
        kind: object.kind,
        name: identityLabel(object.identity),
      })),
    ].sort((left, right) =>
      left.kind === right.kind
        ? left.name.localeCompare(right.name)
        : left.kind.localeCompare(right.kind),
    );
    const planned =
      plan.steps.length === 0
        ? []
        : formatPlan(plan)
            .trimEnd()
            .split("\n")
            .filter((line) => line.length > 0);
    if (planned.length === 0 && invalid.length === 0) return { unmanaged, mismatch: [] };
    return { unmanaged, mismatch: [...invalid, ...planned] };
  } finally {
    await finishQuiet(() => sql.end({ timeout: 5 }));
  }
}

async function listUnmanaged(
  url: string,
  model: Catalog,
  namespace: string,
  roles: RolesInput | undefined,
): Promise<readonly BaselineUnmanaged[]> {
  const compared = await compareLive(url, model, namespace, roles);
  if (compared.mismatch.length > 0) {
    throw attachCliDetail(
      new OkmError(
        "OKM1858",
        `Target already baselined but no longer matches the model.\n${compared.mismatch.join("\n")}`,
        {
          fix: {
            summary:
              "Change the schema or the database until they match. Baseline does not rewrite history.",
          },
        },
      ),
      { detail: untrustedText(compared.mismatch.join("\n"), "user.query") },
    );
  }
  return compared.unmanaged;
}

function isUnmanagedKind(object: CatalogObject): boolean {
  switch (object.kind) {
    case "table":
    case "view":
    case "materializedView":
    case "function":
    case "trigger":
    case "eventTrigger":
    case "extension":
    case "searchLanguage":
    case "type":
    case "sequence":
    case "policy":
      return true;
    default:
      return false;
  }
}

function childOfUnmanaged(object: CatalogObject, unmanaged: ReadonlySet<string>): boolean {
  if (
    object.kind !== "column" &&
    object.kind !== "index" &&
    object.kind !== "constraint" &&
    object.kind !== "trigger" &&
    object.kind !== "policy"
  ) {
    return false;
  }
  const parent = object.identity.parent;
  return unmanaged.has(
    identityKey({ kind: "table", namespace: parent.namespace, name: parent.name }),
  );
}

async function readExisting(
  connection: DriverConnection,
  namespace: string,
): Promise<{ readonly migrationId: string; readonly catalogHash: string } | undefined> {
  const ledger = ledgerTables(namespace);
  const present = await connection.execute(
    `select (${ledgerExists(ledger.meta)}), (${ledgerExists(ledger.history)})`,
  );
  const hasMeta = wireTrue(present.rows[0]?.[0]);
  const hasHistory = wireTrue(present.rows[0]?.[1]);
  if (!hasMeta && !hasHistory) return undefined;
  if (hasMeta) {
    const meta = await connection.execute(
      `select catalog_hash, migration_id from ${ledger.meta} where id = 'head'`,
    );
    const hash = meta.rows[0]?.[0];
    const id = meta.rows[0]?.[1];
    if (typeof hash === "string" && typeof id === "string") {
      return { catalogHash: hash, migrationId: id };
    }
  }
  if (hasHistory) {
    const rows = await connection.execute(
      `select migration_id, catalog_hash from ${ledger.history} order by migration_id, step_index limit 1`,
    );
    const id = rows.rows[0]?.[0];
    const hash = rows.rows[0]?.[1];
    if (typeof id === "string" && typeof hash === "string") {
      return { catalogHash: hash, migrationId: id };
    }
    if (typeof id === "string") {
      return { catalogHash: "", migrationId: id };
    }
  }
  // Empty bootstrap tables: treat as no history so baseline can write.
  return undefined;
}

function recorder(connection: DriverConnection) {
  return (sql: string, params: readonly string[]) => connection.execute(sql, [...params]);
}

function wireTrue(value: string | boolean | null | undefined): boolean {
  return value === true || value === "t" || value === "true";
}
