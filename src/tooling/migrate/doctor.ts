/**
 * `okm doctor`.
 *
 * A code prints `docs/errors/<code>.md`. With no code, the project is loaded and
 * each table's triggers are listed. When a target is configured, the command
 * also connects and checks `minPostgres` and required extensions from
 * `describe()` (D300). A pending migration that creates an extension is not
 * OKM1811 while the package is available. An applied migration is not that
 * exception: dropping the extension afterwards is OKM1811. The same skip
 * applies when the database has no history and no migration files yet (#400).
 * Schema comparison stays on `okm check`. Doctor does not repeat it.
 * When `roles` is set, it checks that those roles
 * exist, that a managed role can be created, and that the application role
 * can reach each managed object.
 */

import { open } from "../../adapters/pg/postgresjs.js";
import { OkmError } from "../../contracts/error.js";
import { formatLiveEventTriggers, readEventTriggers } from "./event-check.js";
import { tagOutcome } from "../cli/outcome.js";
import type { CatalogObject } from "../../contracts/catalog/types.js";
import { assertRoleHealth } from "../../dialects/pg/role/check.js";
import { migrationUrl } from "./purpose-url.js";
import { poolerMessage } from "./pooler.js";
import { resolvePooler } from "./pooler-probe.js";
import { assertSupported, formatEmulation } from "../capabilities/check.js";
import { POSTGRES_FEATURES } from "../capabilities/postgres.js";
import { featuresUsed } from "../capabilities/used.js";
import { readErrorPage, renderErrorPage } from "../errors/page.js";
import { errorDoc } from "../errors/registry.js";
import { omitManagedObjects } from "./managed.js";
import { assertTargetPolicy, listTargets, selectTarget, type InvokeFlags } from "./policy.js";
import { driverUrl } from "./driver-url.js";
import { finishQuiet, sessionFailure } from "./lost.js";
import { projectPath, type ProjectContext } from "./paths.js";
import { siblingFix, siblingGroups, siblingSentence } from "./siblings.js";
import { openProject } from "./project.js";
import {
  assertSchemaExtensions,
  assertSchemaMajor,
  serverChecksSkippedNotice,
} from "./server-requirements.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let rolesCmdModule: Promise<typeof import("./roles-cmd.js")> | undefined;
let siblingRunsModule: Promise<typeof import("./sibling-runs.js")> | undefined;
let partitionMaintainModule: Promise<typeof import("./partition-maintain.js")> | undefined;
let doctorWatchModule: Promise<typeof import("./doctor-watch.js")> | undefined;
let doctorDriftModule: Promise<typeof import("./doctor-drift.js")> | undefined;

/**
 * Explains one code, or lists the triggers on each table.
 *
 * A role check connects as the read-only `check` class. A protected target
 * is allowed. The command does not change the database. Several targets and
 * no `--target` skip the server checks and print
 * {@link serverChecksSkippedNotice}.
 *
 * @param cwd - Project directory
 * @param code - Spec code, when the caller passed one
 * @returns Text for stdout, including the trailing newline
 */
export async function doctorProject(
  project: string | ProjectContext,
  code: string | undefined,
  flags?: InvokeFlags,
): Promise<string> {
  if (code !== undefined) {
    const doc = errorDoc(code);
    if (doc === undefined) {
      throw tagOutcome(
        new OkmError("invalid", `Unknown code ${code}.`, {
          fix: { summary: "Pass a code from the registry, or run okm doctor with no argument." },
        }),
        "usage",
      );
    }
    return readErrorPage(doc.code) ?? renderErrorPage(doc);
  }
  const opened = await openProject(project);
  const emulation = formatEmulation(
    assertSupported(featuresUsed(opened.built.catalog), POSTGRES_FEATURES, "postgres"),
  );
  const objects = omitManagedObjects(opened.built.catalog).objects;
  const targets = listTargets(opened.config);
  let notice = "";
  if (targets.length > 1 && flags?.target === undefined) {
    notice = serverChecksSkippedNotice(targets.length);
  } else if (targets.length === 1 || (targets.length > 1 && flags?.target !== undefined)) {
    const target = selectTarget(opened.config, flags?.target);
    assertTargetPolicy(target, "check", flags?.allowProtected ?? false);
    const directory = projectPath(opened.cwd, opened.config.migrations ?? "migrations");
    await assertSchemaMajor(target.url, opened.built);
    await assertSchemaExtensions(
      target.url,
      opened.built,
      directory,
      opened.config.namespace ?? "public",
      opened.config.roles?.migration.name,
    );
  }
  if (opened.config.roles !== undefined) {
    const target = selectTarget(opened.config, flags?.target);
    assertTargetPolicy(target, "check", flags?.allowProtected ?? false);
    const url = migrationUrl(opened.config, target);
    const pooled = await resolvePooler(url);
    if (pooled.pooled) notice += `${poolerMessage(pooled)}\n`;
    const pool = open({ url: driverUrl(url), max: 1 });
    try {
      await assertRoleHealth(pool, opened.config.roles, objects);
      const { roleDoctorNotes } = await (rolesCmdModule ??= import("./roles-cmd.js"));
      notice += await roleDoctorNotes(pool, opened.config.roles.app.name);
    } catch (error) {
      throw sessionFailure(error) ?? error;
    } finally {
      await finishQuiet(() => pool.close());
    }
  }
  const siblingFound = siblingGroups(
    projectPath(opened.cwd, opened.config.migrations ?? "migrations"),
  );
  const siblingRuns =
    siblingFound.length > 0
      ? await (
          await (siblingRunsModule ??= import("./sibling-runs.js"))
        ).readSiblingRuns(opened.config)
      : undefined;
  const siblings = siblingFound
    .map(
      (group) =>
        `OKM1548 ${siblingSentence(group, siblingRuns)} ${siblingFix(group, siblingRuns)}\n`,
    )
    .join("");
  let events = formatDeclaredEventTriggers(objects);
  if (targets.length === 1 || (targets.length > 1 && flags?.target !== undefined)) {
    const target = selectTarget(opened.config, flags?.target);
    const declared = new Set(
      objects.flatMap((object) => (object.kind === "eventTrigger" ? [object.identity.name] : [])),
    );
    try {
      events = formatLiveEventTriggers(await readEventTriggers(target.url), declared);
    } catch {
      events = formatDeclaredEventTriggers(objects);
    }
  }
  let partitions = "";
  if (targets.length === 1 || (targets.length > 1 && flags?.target !== undefined)) {
    const target = selectTarget(opened.config, flags?.target);
    try {
      const { partitionDoctorLines } = await (partitionMaintainModule ??=
        import("./partition-maintain.js"));
      const lines = await partitionDoctorLines(
        target.url,
        opened.built.catalog,
        opened.config.namespace ?? "public",
        opened.config.roles?.migration.name,
      );
      if (lines.length > 0) partitions = `${lines.join("\n")}\n`;
    } catch {
      partitions = "";
    }
  }
  let watch = "";
  if (targets.length === 1 || (targets.length > 1 && flags?.target !== undefined)) {
    const target = selectTarget(opened.config, flags?.target);
    const url = opened.config.listen ?? target.url;
    try {
      const { watchDoctorText } = await (doctorWatchModule ??= import("./doctor-watch.js"));
      watch = await watchDoctorText(
        url,
        opened.config.namespace ?? "public",
        opened.config.listen !== undefined,
      );
    } catch {
      watch = "watch: push does not work on this URL (the connection failed).\n";
    }
  }
  let catalog = "";
  if (targets.length === 1 || (targets.length > 1 && flags?.target !== undefined)) {
    const { doctorCatalogText } = await (doctorDriftModule ??= import("./doctor-drift.js"));
    catalog = await doctorCatalogText(opened, selectTarget(opened.config, flags?.target));
  }
  return `${emulation}${notice}${siblings}${formatTriggers(objects)}${events}${partitions}${watch}${catalog}`;
}

/**
 * One line per table that has a trigger.
 *
 * @param objects - Catalog objects
 * @returns The listing, or `no triggers` when none are present
 */
export function formatTriggers(objects: readonly CatalogObject[]): string {
  const tables = new Map<string, string[]>();
  for (const object of objects) {
    if (object.kind !== "trigger") continue;
    const table = object.identity.parent.name;
    const names = tables.get(table) ?? [];
    names.push(object.identity.name);
    tables.set(table, names);
  }
  if (tables.size === 0) return "no triggers\n";
  const lines = [...tables.entries()]
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .map(([table, names]) => `${table}: ${[...names].sort().join(", ")}`);
  return `${lines.join("\n")}\n`;
}

function formatDeclaredEventTriggers(objects: readonly CatalogObject[]): string {
  const lines = objects.flatMap((object) => {
    if (object.kind !== "eventTrigger") return [];
    const tags = object.definition.tags?.join(", ") ?? object.definition.event;
    return [
      `event trigger ${object.identity.name} declared ${tags} calls ${object.definition.calls.name}`,
    ];
  });
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}
