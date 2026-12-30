/**
 * Postgres DDL lowering.
 *
 * Table, column, constraint, index, type, extension, routine, view, policy,
 * privilege, sequence, check, and row-rewrite changes return every physical
 * statement for that one logical change. Output for a catalog pair stays the
 * recorded plan.
 */

import { isComposite } from "../../contracts/catalog/composite.js";
import { isDomain } from "../../contracts/catalog/enum.js";
import { isRange } from "../../contracts/catalog/range.js";
import { fitIdentifier } from "../../contracts/catalog/identifier.js";
import { OkmError } from "../../contracts/error.js";
import type {
  Catalog,
  TypeDefinition,
  CatalogObject,
  ColumnObject,
  ConstraintObject,
  ExtensionObject,
  FunctionObject,
  IndexObject,
  SearchLanguageObject,
  SequenceObject,
  TableObject,
  MaterializedViewObject,
  PolicyObject,
  TriggerObject,
  TypeObject,
  ViewObject,
} from "../../contracts/catalog/types.js";
import {
  sealLowered,
  type DdlStep,
  type LogicalChange,
  type LivePartition,
  type LoweredStep,
  type TypeHome,
} from "../ddl.js";
import { typeInHome } from "./type-home.js";
import {
  dropPartitionedIndex,
  partitionedIndexStatements,
  partitionIndexRenames,
} from "./partition-index.js";
import {
  conversionStatements,
  liveAttachStatements,
  newChildStatements,
  partitionConstraintStatements,
  type PartitionStatement,
} from "./partition-sql.js";
import { ddlStep } from "../ddl-step.js";
import { classOf, type StepKind } from "../step-class.js";
import {
  alterColumnSql,
  type ColumnRecast,
  alterEventTriggerSql,
  createObjectSql,
  createTableSql,
  dropObjectSql,
  ownerSql,
  renameEventTriggerSql,
  definerRevokeSql,
  functionSql,
  policyAlterPlan,
  policyCreatePlan,
  policyDropPlan,
  qualify,
  signature,
  refreshMaterializedViewSql,
  routineSchema,
  validatesNotNull,
  viewSql,
} from "./ddl.js";
import { alterSearchLanguageSql, createSearchLanguageSql } from "./search-ddl.js";
import { privilegeSql } from "./role/sql.js";
import { quoteLiteral, quoteIdent } from "./quote.js";
import { notNullSteps } from "./table-safe.js";
import { typeChangeKeepsStorage } from "./type-change.js";
import { storageStatements } from "./storage.js";

const ACCESS = "ACCESS EXCLUSIVE";
/**
 * `alter type ... add value` and `... rename value` lock the type object in
 * `ExclusiveLock` mode and no table (checked in `pg_locks`). Readers of the
 * type's columns keep running. `create type` for a new enum takes only an
 * `AccessShareLock` on the type it creates.
 */
const TYPE_LOCK = "ExclusiveLock on the type, no table lock";
const NEW_TYPE_LOCK = "AccessShareLock on the new type, no table lock";
const SHARE = "SHARE";
const SHARE_UPDATE = "SHARE UPDATE EXCLUSIVE";
const ROW = "ROW EXCLUSIVE";

/**
 * Lowers one logical change to Postgres statements.
 *
 * Every returned step has non-empty SQL, a kind, and the class of that kind.
 *
 * @param change - Logical change from the planner
 * @returns Physical steps in apply order
 * @throws OkmError OKM1559 when a step breaks that contract
 */
export function lowerPostgres(change: LogicalChange): readonly LoweredStep[] {
  try {
    return sealLowered(lowerChange(change));
  } catch (error) {
    if (error instanceof OkmError) throw error;
    if (error instanceof TypeError) {
      throw new OkmError("OKM1559", "Postgres lowering was given a change it cannot read.", {
        cause: error,
        fix: { summary: "Pass a complete logical change to the Postgres lowering." },
      });
    }
    throw error;
  }
}

function lowerChange(change: LogicalChange): readonly DdlStep[] {
  // The planner names the managed types. A change made by hand has only its own schema.
  const types: TypeHome = change.types ?? {
    schema: "schema" in change ? change.schema : "public",
    names: new Set(),
  };
  switch (change.op) {
    case "pending":
      return [];
    case "rename-table":
      return [
        ddlStep(
          `alter table ${qualify(change.schema, change.from)} rename to ${quoteIdent(change.to)}`,
          "rename-table",
          "ddl",
          ACCESS,
        ),
      ];
    case "set-table-schema":
      return [
        ddlStep(
          `alter table ${qualify(change.from, change.name)} set schema ${quoteIdent(change.schema)}`,
          "set-table-schema",
          "ddl",
          ACCESS,
        ),
      ];
    case "rename-column":
      return [
        ddlStep(
          `alter table ${qualify(change.schema, change.table)} rename column ${quoteIdent(change.from)} to ${quoteIdent(change.to)}`,
          "rename-column",
          "ddl",
          ACCESS,
        ),
      ];
    case "rename-constraint":
      return [
        ddlStep(
          `alter table ${qualify(change.schema, change.table)} rename constraint ${quoteIdent(change.from)} to ${quoteIdent(change.to)}`,
          "rename-constraint",
          "ddl",
          ACCESS,
        ),
      ];
    case "rename-index":
      return [
        ddlStep(
          `alter index ${qualify(change.schema, change.from)} rename to ${quoteIdent(change.to)}`,
          "rename-index",
          "ddl",
          SHARE_UPDATE,
        ),
        ...(change.partitioned === undefined
          ? []
          : statementsOf(
              partitionIndexRenames(change.partitioned, change.schema, change.from, change.to),
            )),
      ];
    case "drop-table":
    case "drop-column":
    case "drop-constraint":
      return dropRelation(change.object, homeOf(change.object, change.schema), dropKind(change.op));
    case "comment":
      return commentChange(change.object, homeOf(change.object, change.schema), change.text);
    case "set-table-storage": {
      const schema = homeOf(change.after, change.schema);
      const qualified = qualify(schema, change.after.identity.name);
      const partitioned =
        change.before.definition.partition !== undefined ||
        change.after.definition.partition !== undefined;
      return storageStatements(
        qualified,
        change.before.definition.storage,
        change.after.definition.storage,
        partitioned,
        `Table ${change.after.identity.name}`,
      ).map((statement) => {
        const step = ddlStep(
          statement.sql,
          statement.kind,
          "ddl",
          statement.kind === "set-persistence" ? ACCESS : SHARE_UPDATE,
        );
        return statement.kind === "set-persistence"
          ? { ...step, weight: "rewrite" as const }
          : step;
      });
    }
    case "create-table": {
      const schema = homeOf(change.table, change.schema);
      const owner =
        change.table.provenance.name === "auditDdl" ? auditOwner(change.catalog) : undefined;
      return [
        ...schemaStep(schema, change.schema, owner),
        ddlStep(
          createTableSql(change.table, change.catalog, schema, types),
          "create-table",
          "ddl",
          ACCESS,
        ),
        ...statementsOf(newChildStatements(change.table, change.catalog, schema)),
        ...(owner === undefined
          ? []
          : [
              ddlStep(
                ownerSql("table", qualify(schema, change.table.identity.name), owner),
                "alter-owner",
                "ddl",
                ACCESS,
              ),
            ]),
        ...foldedComments(change.table, change.catalog, schema),
      ];
    }
    case "add-column":
      return withObjectComment(
        addColumn(change.column, change.schema, change.tableIsNew, types),
        change.column,
        change.schema,
      );
    case "rebuild-generated":
      return withObjectComment(
        rebuildGenerated(change.column, change.schema, types),
        change.column,
        change.schema,
      );
    case "recompute-generated":
      return recomputeGenerated(change.column, change.schema);
    case "add-constraint":
      return withObjectComment(
        addConstraint(change.constraint, change.schema),
        change.constraint,
        change.schema,
      );
    case "attach-partition":
      return statementsOf(
        liveAttachStatements(
          change.table,
          change.catalog,
          change.schema,
          change.children,
          change.inside,
        ),
      );
    case "convert-partition":
      return statementsOf(
        conversionStatements(
          change.table,
          change.catalog,
          change.before,
          change.schema,
          change.attach,
          change.others,
          types,
          change.changed,
        ),
      );
    case "partition-constraint":
      return statementsOf(
        partitionConstraintStatements(
          change.table,
          change.constraint,
          change.schema,
          change.stage,
          change.swap,
          change.held,
        ),
      );
    case "create-index":
      return withObjectComment(
        createIndex(
          change.index,
          change.schema,
          change.onExistingTable,
          change.partitioned,
          change.live,
          change.resume,
        ),
        change.index,
        change.schema,
      );
    case "drop-index":
      return dropIndex(
        change.index,
        change.schema,
        change.onExistingTable,
        change.partitioned === true,
      );
    case "create-type":
      return withObjectComment(
        createType(change.object, change.schema, types),
        change.object,
        change.schema,
      );
    case "drop-type":
      return dropType(change.object, change.schema);
    case "add-enum-values":
      return addEnumValues(change.schema, change.name, change.before, change.after);
    case "rename-enum-value":
      return renameEnumValue(change.schema, change.name, change.from, change.to);
    case "replace-enum":
      return replaceEnum(change.schema, change.name, change.labels, change.columns);
    case "alter-domain-check":
      return alterDomainCheck(change.schema, change.name, change.expression);
    case "create-search-language":
      return withObjectComment(
        createSearchLanguageSql(change.object, change.schema).map((sql) =>
          ddlStep(sql, "create-search-language", "ddl", SHARE_UPDATE),
        ),
        change.object,
        change.schema,
      );
    case "alter-search-language":
      return alterSearchLanguageSql(change.before, change.after, change.schema).map((sql) =>
        ddlStep(sql, "alter-search-language", "ddl", SHARE_UPDATE),
      );
    case "drop-search-language":
      return dropSearchLanguage(change.object, change.schema);
    case "create-extension":
      return createExtension(change.object, change.schema);
    case "drop-extension":
      return dropExtension(change.object, change.schema);
    case "move-extension":
      return moveExtension(change.name, change.schema);
    case "update-extension":
      return updateExtension(change.name, change.version);
    case "create-function": {
      const schema = homeOf(change.object, change.schema);
      return [
        ...schemaStep(schema, change.schema),
        ...withOwner(
          withDefinerRevoke(
            withObjectComment(
              createRoutine(change.object, schema, "create-function", schema, types),
              change.object,
              schema,
              types,
            ),
            change.object,
            schema,
            types,
          ),
          change.object,
          schema,
          types,
        ),
      ];
    }
    case "drop-function":
      return dropRoutine(
        change.object,
        homeOf(change.object, change.schema),
        "drop-function",
        types,
      );
    case "replace-function": {
      const schema = homeOf(change.object, change.schema);
      return withDefinerRevoke(
        withObjectComment(
          replaceRoutine(functionSql(change.object, schema, true, types), "replace-function"),
          change.object,
          schema,
          types,
        ),
        change.object,
        schema,
        types,
      );
    }
    case "create-trigger":
      return withObjectComment(
        createRoutine(change.object, change.schema, "create-trigger", change.planSchema, types),
        change.object,
        change.schema,
      );
    case "replace-trigger":
      return withObjectComment(
        replaceTrigger(change.object, change.schema, change.planSchema, types),
        change.object,
        change.schema,
      );
    case "drop-trigger":
      return dropRoutine(change.object, change.schema, "drop-trigger");
    case "create-event-trigger":
      return withObjectComment(
        [
          ...withEventOwner(
            [
              ddlStep(
                createObjectSql(change.object, change.schema) ?? "",
                "create-event-trigger",
                "ddl",
                ACCESS,
              ),
              ...(change.object.definition.enabled === "origin"
                ? []
                : [
                    ddlStep(
                      alterEventTriggerSql(
                        change.object.identity.name,
                        change.object.definition.enabled,
                      ),
                      "alter-event-trigger",
                      "ddl",
                      ACCESS,
                    ),
                  ]),
            ],
            change.object,
          ),
        ],
        change.object,
        change.schema,
      );
    case "drop-event-trigger":
      return [
        ddlStep(
          dropObjectSql(change.object, change.schema) ?? "",
          "drop-event-trigger",
          "ddl",
          ACCESS,
        ),
      ];
    case "alter-event-trigger":
      return [
        ddlStep(
          alterEventTriggerSql(change.name, change.enabled),
          "alter-event-trigger",
          "ddl",
          ACCESS,
        ),
      ];
    case "rename-event-trigger":
      return [
        ddlStep(
          renameEventTriggerSql(change.from, change.to),
          "rename-event-trigger",
          "ddl",
          ACCESS,
        ),
      ];
    case "alter-owner":
      return [
        ddlStep(ownerSql(change.kind, change.sql, change.owner), "alter-owner", "ddl", ACCESS),
      ];
    case "create-schema":
      return [
        ddlStep(
          `create schema if not exists ${quoteIdent(change.name)}`,
          "create-schema",
          "ddl",
          ACCESS,
        ),
      ];
    case "create-view":
      return withObjectComment(
        createRoutine(change.object, change.schema, "create-view"),
        change.object,
        change.schema,
      );
    case "drop-view":
      return dropRoutine(change.object, change.schema, "drop-view");
    case "replace-view":
      return withObjectComment(
        replaceRoutine(viewSql(change.object, change.schema, true), "replace-view"),
        change.object,
        change.schema,
      );
    case "rename-view-column":
      return [
        ddlStep(
          `alter view ${qualify(change.schema, change.object.identity.name)} rename column ${quoteIdent(change.from)} to ${quoteIdent(change.to)}`,
          "rename-view-column",
          "ddl",
          ACCESS,
        ),
      ];
    case "create-matview":
      return withObjectComment(
        createRoutine(change.object, change.schema, "create-matview"),
        change.object,
        change.schema,
      );
    case "drop-matview":
      return dropRoutine(change.object, change.schema, "drop-matview");
    case "refresh-matview":
      return [
        ddlStep(
          refreshMaterializedViewSql(change.object, change.schema, false),
          "refresh-matview",
          "backfill",
          ACCESS,
        ),
      ];
    case "create-policy":
      return withObjectComment(
        policySteps(policyCreatePlan(change.object, change.schema), change.object),
        change.object,
        change.schema,
      );
    case "alter-policy":
      return withObjectComment(
        policySteps(policyAlterPlan(change.object, change.schema, change.toOnly), change.object),
        change.object,
        change.schema,
      );
    case "drop-policy":
      return policySteps(policyDropPlan(change.object, change.schema), change.object);
    case "privileges":
      return privilegeSteps(
        change.phase,
        change.before,
        change.after,
        change.schema,
        change.recreated,
        types,
      );
    case "create-sequence":
      return withObjectComment(
        createRoutine(change.object, change.schema, "create-sequence"),
        change.object,
        change.schema,
      );
    case "drop-sequence":
      return dropRoutine(change.object, change.schema, "drop-sequence");
    case "rename-sequence":
      return [
        ddlStep(
          `alter sequence ${qualify(change.schema, change.from)} rename to ${quoteIdent(change.to)}`,
          "rename-sequence",
          "ddl",
          ACCESS,
        ),
      ];
    case "swap-check":
      return swapCheck(change.schema, change.table, change.name, change.expression, change.kind);
    case "rewrite-values":
      return rewriteValues(change);
    case "alter-column":
      return alterColumn(change.before, change.after, change.schema, change.catalogs, types);
    case "add-attribute":
      return addAttribute(change, types);
    case "drop-attribute":
      return [
        ddlStep(
          `alter type ${qualify(change.schema, change.type)} drop attribute ${quoteIdent(change.name)}`,
          "drop-attribute",
          "ddl",
          ACCESS,
        ),
      ];
    case "rename-attribute":
      return [
        ddlStep(
          `alter type ${qualify(change.schema, change.type)} rename attribute ${quoteIdent(change.from)} to ${quoteIdent(change.to)}`,
          "rename-attribute",
          "ddl",
          ACCESS,
        ),
      ];
    case "alter-attribute":
      return [
        ddlStep(
          `alter type ${qualify(change.schema, change.type)} alter attribute ${quoteIdent(change.name)} type ${typeInHome(change.dataType, types)}`,
          "alter-attribute",
          "ddl",
          ACCESS,
        ),
      ];
    case "swap-composite":
      return swapComposite(change, types);
    case "swap-range":
      return swapRange(change, types);
    case "rename-type":
      return change.from === change.multirangeFrom
        ? [
            ddlStep(
              `alter type ${qualify(change.schema, change.from)} rename to ${quoteIdent(change.to)}`,
              "rename-enum",
              "ddl",
              ACCESS,
            ),
          ]
        : [
            ddlStep(
              `alter type ${qualify(change.schema, change.from)} rename to ${quoteIdent(change.to)}`,
              "rename-enum",
              "ddl",
              ACCESS,
            ),
            ddlStep(
              `alter type ${qualify(change.schema, change.multirangeFrom)} rename to ${quoteIdent(change.multirangeTo)}`,
              "rename-enum",
              "ddl",
              ACCESS,
            ),
          ];
    case "fill-attribute":
      return [
        ddlStep(
          `update ${qualify(change.schema, change.table)} set ${quoteIdent(change.column)}.${quoteIdent(change.field)} = ${change.expression}`,
          "backfill-expand",
          "backfill",
          ROW,
        ),
      ];
    case "comment-view-column":
      return viewColumnComment(change.schema, change.view, change.column, change.text);
    case "comment-attribute":
      return [
        ddlStep(
          `comment on column ${qualify(change.schema, change.type)}.${quoteIdent(change.field)} is ${change.text === null ? "null" : quoteLiteral(change.text)}`,
          "comment",
          "ddl",
          SHARE_UPDATE,
        ),
      ];
    default:
      return unmet(change);
  }
}

function auditOwner(source: { readonly objects: readonly CatalogObject[] }): string | undefined {
  const found = source.objects.find(
    (object) => object.kind === "function" && object.identity.name === "okm_audit_ddl",
  );
  if (found === undefined || found.kind !== "function") return undefined;
  const owner = found.definition.ownedBy;
  if (owner === undefined || owner.includes("{okm_role:")) return undefined;
  return owner;
}

/**
 * The schema an object is created in.
 *
 * A routine keeps the schema `fn({ schema })` named. `public` is the default
 * `schema()` compiles, so a routine in it follows the plan's schema, which
 * `defineConfig({ namespace })` and a tenant template change. Every other
 * object follows the plan, except what `auditDdl` places in its own schema.
 *
 * @param object - Object being created, replaced, or dropped
 * @param fallback - The plan's schema
 */
function homeOf(object: CatalogObject, fallback: string): string {
  if (object.kind === "function") return routineSchema(object.identity.namespace, fallback);
  if (object.provenance.name !== "auditDdl") return fallback;
  if ("namespace" in object.identity && object.identity.namespace.form === "static") {
    return object.identity.namespace.name;
  }
  if ("parent" in object.identity && object.identity.parent.namespace.form === "static") {
    return object.identity.parent.namespace.name;
  }
  return fallback;
}

/**
 * The schema of the function a trigger calls: its own namespace, else the plan's schema.
 *
 * The same rule places the function, and it does not follow the trigger's table.
 *
 * @param trigger - Trigger being created or replaced
 * @param fallback - The plan's schema, not the table's
 */
function calledSchema(trigger: TriggerObject, fallback: string): string {
  return routineSchema(trigger.definition.calls.namespace, fallback);
}

function schemaStep(schema: string, fallback: string, owner?: string): readonly DdlStep[] {
  if (schema === fallback) return [];
  const steps = [
    ddlStep(`create schema if not exists ${quoteIdent(schema)}`, "create-schema", "ddl", ACCESS),
  ];
  if (owner !== undefined) {
    steps.push(
      ddlStep(
        `alter schema ${quoteIdent(schema)} owner to ${quoteIdent(owner)}`,
        "alter-owner",
        "ddl",
        ACCESS,
      ),
    );
  }
  return steps;
}

function withOwner(
  steps: readonly DdlStep[],
  object: FunctionObject,
  schema: string,
  types: TypeHome,
): readonly DdlStep[] {
  const owner = object.definition.ownedBy;
  if (owner === undefined) return steps;
  if (owner.includes("{okm_role:")) {
    throw new OkmError(
      "OKM1931",
      `Function ${object.identity.name} still names a roles key. Configure roles before planning.`,
      { fix: { summary: "Add the role to okmodel.config.ts." } },
    );
  }
  const sql = `${qualify(schema, object.identity.name)}(${signature(object.identity.argTypes, types)})`;
  return [...steps, ddlStep(ownerSql("function", sql, owner), "alter-owner", "ddl", ACCESS)];
}

function withEventOwner(steps: readonly DdlStep[], object: CatalogObject): readonly DdlStep[] {
  if (object.kind !== "eventTrigger" || object.definition.ownedBy === undefined) return steps;
  const owner = object.definition.ownedBy;
  if (owner.includes("{okm_role:")) {
    throw new OkmError(
      "OKM1931",
      `Event trigger ${object.identity.name} still names a roles key.`,
      { fix: { summary: "Add the role to okmodel.config.ts." } },
    );
  }
  return [
    ...steps,
    ddlStep(
      ownerSql("event trigger", quoteIdent(object.identity.name), owner),
      "alter-owner",
      "ddl",
      ACCESS,
    ),
  ];
}

function withObjectComment(
  steps: readonly DdlStep[],
  object: CatalogObject,
  schema: string,
  types?: TypeHome,
): readonly DdlStep[] {
  const own =
    object.comment === undefined ? [] : commentChange(object, schema, object.comment, types);
  return [...steps, ...own, ...viewColumnComments(object, schema)];
}

/**
 * `COMMENT ON COLUMN` for each output column of a view or materialized view that has one.
 *
 * A view column comment lives on the column list, not on a column object, so a create
 * or a replace has to write it. `CREATE OR REPLACE VIEW` keeps the old comments, and
 * a drop and create loses them, so both write the declared ones again.
 */
function viewColumnComments(object: CatalogObject, schema: string): readonly DdlStep[] {
  if (object.kind !== "view" && object.kind !== "materializedView") return [];
  return object.definition.columns.flatMap((column) =>
    column.comment === undefined
      ? []
      : viewColumnComment(schema, object.identity.name, column.name, column.comment),
  );
}

function viewColumnComment(
  schema: string,
  view: string,
  column: string,
  text: string | null,
): readonly DdlStep[] {
  const value = text === null ? "null" : quoteLiteral(text);
  return [
    ddlStep(
      `comment on column ${qualify(schema, view)}.${quoteIdent(column)} is ${value}`,
      "comment",
      "ddl",
      SHARE_UPDATE,
    ),
  ];
}

function withDefinerRevoke(
  steps: readonly DdlStep[],
  object: FunctionObject,
  schema: string,
  types: TypeHome,
): readonly DdlStep[] {
  const sql = definerRevokeSql(object, schema, types);
  if (sql === undefined) return steps;
  return [...steps, ddlStep(sql, "revoke", "ddl", ACCESS)];
}

function commentChange(
  object: CatalogObject,
  schema: string,
  text: string | null,
  types: TypeHome = { schema, names: new Set() },
): readonly DdlStep[] {
  const target = commentTarget(object, schema, types);
  if (target === undefined) return [];
  const value = text === null ? "null" : quoteLiteral(text);
  return [ddlStep(`comment on ${target} is ${value}`, "comment", "ddl", SHARE_UPDATE)];
}

/**
 * Comments for objects created inside `CREATE TABLE`.
 *
 * Columns and identity sequences have no step of their own on a new table.
 *
 * @param table - Table just created
 * @param catalog - Catalog the plan is building
 * @param schema - Schema name
 * @returns Comment steps, in catalog order
 */
function foldedComments(table: TableObject, catalog: Catalog, schema: string): readonly DdlStep[] {
  const steps: DdlStep[] = [];
  if (table.comment !== undefined) steps.push(...commentChange(table, schema, table.comment));
  for (const object of catalog.objects) {
    if (object.comment === undefined) continue;
    if (object.kind === "column" && object.identity.parent.name === table.identity.name) {
      steps.push(...commentChange(object, schema, object.comment));
    }
    if (
      object.kind === "sequence" &&
      object.dependencies.some(
        (edge) => edge.target.kind === "table" && edge.target.name === table.identity.name,
      )
    ) {
      steps.push(...commentChange(object, schema, object.comment));
    }
  }
  return steps;
}

function commentTarget(object: CatalogObject, schema: string, types: TypeHome): string | undefined {
  switch (object.kind) {
    case "table":
      return `table ${qualify(schema, object.identity.name)}`;
    case "column":
      return `column ${qualify(schema, object.identity.parent.name)}.${quoteIdent(object.identity.name)}`;
    case "index":
      return `index ${qualify(schema, object.identity.name)}`;
    case "view":
      return `view ${qualify(schema, object.identity.name)}`;
    case "materializedView":
      return `materialized view ${qualify(schema, object.identity.name)}`;
    case "function":
      return `${object.definition.routine === "procedure" ? "procedure" : "function"} ${qualify(schema, object.identity.name)}(${signature(object.identity.argTypes, types)})`;
    case "trigger":
      return `trigger ${quoteIdent(object.identity.name)} on ${qualify(schema, object.identity.parent.name)}`;
    case "eventTrigger":
      return `event trigger ${quoteIdent(object.identity.name)}`;
    case "searchLanguage":
      return `text search configuration ${qualify(schema, object.identity.name)}`;
    case "sequence":
      return `sequence ${qualify(schema, object.identity.name)}`;
    case "type":
      return `type ${qualify(schema, object.identity.name)}`;
    case "constraint":
      if (
        object.definition.constraintKind !== "check" &&
        object.definition.constraintKind !== "foreignKey" &&
        object.definition.constraintKind !== "exclusion"
      ) {
        return undefined;
      }
      return `constraint ${quoteIdent(object.identity.name)} on ${qualify(schema, object.identity.parent.name)}`;
    case "policy":
      return `policy ${quoteIdent(object.identity.name)} on ${qualify(schema, object.identity.parent.name)}`;
    default:
      return undefined;
  }
}

function unmet(change: never): never {
  throw new OkmError("invalid", `Postgres lowering has no variant for ${JSON.stringify(change)}.`, {
    fix: { summary: "Add the variant to the Postgres lowering." },
  });
}

function dropKind(op: "drop-table" | "drop-column" | "drop-constraint"): StepKind {
  if (op === "drop-table") return "drop-table";
  if (op === "drop-column") return "drop-column";
  return "drop-constraint";
}

function dropRelation(object: CatalogObject, schema: string, kind: StepKind): readonly DdlStep[] {
  const sql = dropObjectSql(object, schema);
  if (sql === undefined) return [];
  return [ddlStep(sql, kind, "ddl", ACCESS)];
}

function addColumn(
  column: ColumnObject,
  schema: string,
  tableIsNew: boolean,
  types: TypeHome,
): readonly DdlStep[] {
  const sql = createObjectSql(column, schema, schema, types);
  if (sql === undefined) return [];
  const kind = requiredColumn(column) && !tableIsNew ? "add-column-required" : "add-column";
  const step = ddlStep(sql, kind, "ddl", ACCESS);
  if (!tableIsNew && column.definition.generated?.stored === true) {
    return [{ ...step, weight: "rewrite" }];
  }
  return [step];
}

/** One statement, so no other session sees the table without the column. */
function rebuildGenerated(
  column: ColumnObject,
  schema: string,
  types: TypeHome,
): readonly DdlStep[] {
  const add = createObjectSql(column, schema, schema, types);
  if (add === undefined) return [];
  const table = qualify(schema, column.identity.parent.name);
  const head = `alter table ${table} `;
  const sql = `${head}drop column ${quoteIdent(column.identity.name)}, ${add.slice(head.length)}`;
  return [{ ...ddlStep(sql, "set-generated", "ddl", ACCESS), weight: "rewrite" }];
}

function recomputeGenerated(column: ColumnObject, schema: string): readonly DdlStep[] {
  const generated = column.definition.generated;
  if (generated === undefined) return [];
  const sql = `alter table ${qualify(schema, column.identity.parent.name)} alter column ${quoteIdent(column.identity.name)} set expression as (${generated.expression})`;
  return [{ ...ddlStep(sql, "set-generated", "ddl", ACCESS), weight: "rewrite" }];
}

function addConstraint(constraint: ConstraintObject, schema: string): readonly DdlStep[] {
  const sql = createObjectSql(constraint, schema);
  if (sql === undefined) return [];
  const step = ddlStep(sql, "add-constraint", "ddl", ACCESS);
  const { constraintKind, withoutOverlaps } = constraint.definition;
  if (constraintKind === "exclusion" || withoutOverlaps === true)
    return [{ ...step, weight: "blocking" }];
  return [step];
}

function statementsOf(statements: readonly PartitionStatement[]): readonly DdlStep[] {
  return statements.map((statement) => {
    const step = ddlStep(
      statement.sql,
      statement.kind,
      "ddl",
      statement.lock,
      statement.transactional !== false,
    );
    return statement.weight === undefined ? step : { ...step, weight: statement.weight };
  });
}

function createIndex(
  index: IndexObject,
  schema: string,
  onExistingTable: boolean,
  partitioned: TableObject | undefined,
  live: LivePartition | undefined,
  resume: boolean | undefined,
): readonly DdlStep[] {
  if (onExistingTable && partitioned !== undefined) {
    return statementsOf(partitionedIndexStatements(partitioned, index, schema, live, resume));
  }
  const sql = createObjectSql(index, schema);
  if (sql === undefined) return [];
  if (!onExistingTable) return [ddlStep(sql, "create-index", "ddl", SHARE)];
  return [
    {
      ...ddlStep(concurrentIndexSql(sql), "create-index", "ddl", SHARE_UPDATE, false),
      safeRewrite: true,
    },
  ];
}

function dropIndex(
  index: IndexObject,
  schema: string,
  onExistingTable: boolean,
  partitioned: boolean,
): readonly DdlStep[] {
  if (onExistingTable && partitioned) {
    const { sql, kind, lock } = dropPartitionedIndex(schema, index.identity.name);
    return [ddlStep(sql, kind, "ddl", lock, true, [index.identity.parent.name])];
  }
  const sql = dropObjectSql(index, schema);
  if (sql === undefined) return [];
  if (!onExistingTable) return [ddlStep(sql, "drop-index", "ddl", ACCESS)];
  return [
    {
      ...ddlStep(concurrentDropIndexSql(sql), "drop-index", "ddl", SHARE_UPDATE, false, [
        index.identity.parent.name,
      ]),
      safeRewrite: true,
    },
  ];
}

function concurrentIndexSql(sql: string): string {
  const unique = "create unique index ";
  const plain = "create index ";
  if (sql.startsWith(unique)) return `create unique index concurrently ${sql.slice(unique.length)}`;
  if (sql.startsWith(plain)) return `create index concurrently ${sql.slice(plain.length)}`;
  return sql;
}

function concurrentDropIndexSql(sql: string): string {
  const prefix = "drop index ";
  if (!sql.startsWith(prefix)) return sql;
  return `drop index concurrently ${sql.slice(prefix.length)}`;
}

function createType(object: TypeObject, schema: string, types: TypeHome): readonly DdlStep[] {
  const sql = createObjectSql(object, schema, schema, types);
  if (sql === undefined) return [];
  const composite = isComposite(object.definition);
  const kind = composite
    ? "create-composite"
    : isRange(object.definition)
      ? "create-range"
      : isDomain(object.definition)
        ? "create-domain"
        : "create-enum";
  const steps: DdlStep[] = [
    ddlStep(sql, kind, "ddl", kind === "create-enum" ? NEW_TYPE_LOCK : ACCESS),
  ];
  if (composite) {
    for (const field of object.definition.fields) {
      if (field.comment === undefined) continue;
      steps.push(
        ddlStep(
          `comment on column ${qualify(schema, object.identity.name)}.${quoteIdent(field.name)} is ${quoteLiteral(field.comment)}`,
          "comment",
          "ddl",
          SHARE_UPDATE,
        ),
      );
    }
  }
  return steps;
}

function addAttribute(
  change: {
    readonly schema: string;
    readonly type: string;
    readonly name: string;
    readonly dataType: string;
    readonly comment?: string;
  },
  types: TypeHome,
): readonly DdlStep[] {
  const steps: DdlStep[] = [
    ddlStep(
      `alter type ${qualify(change.schema, change.type)} add attribute ${quoteIdent(change.name)} ${typeInHome(change.dataType, types)}`,
      "add-attribute",
      "ddl",
      ACCESS,
    ),
  ];
  if (change.comment !== undefined) {
    steps.push(
      ddlStep(
        `comment on column ${qualify(change.schema, change.type)}.${quoteIdent(change.name)} is ${quoteLiteral(change.comment)}`,
        "comment",
        "ddl",
        SHARE_UPDATE,
      ),
    );
  }
  return steps;
}

function swapComposite(
  change: {
    readonly schema: string;
    readonly name: string;
    readonly fields: readonly { readonly name: string; readonly dataType: string }[];
    readonly columns: readonly {
      readonly table: string;
      readonly schema?: string;
      readonly column: string;
      readonly defaultExpression?: string;
    }[];
  },
  types: TypeHome,
): readonly DdlStep[] {
  const fresh = `${change.name}_okm_new`;
  const retired = `${change.name}_okm_old`;
  const body = change.fields
    .map((field) => `${quoteIdent(field.name)} ${typeInHome(field.dataType, types)}`)
    .join(", ");
  const steps: DdlStep[] = [
    ddlStep(
      `create type ${qualify(change.schema, fresh)} as (${body})`,
      "create-composite",
      "ddl",
      ACCESS,
    ),
  ];
  for (const column of change.columns) {
    const table = qualify(column.schema ?? change.schema, column.table);
    const columnName = quoteIdent(column.column);
    if (column.defaultExpression !== undefined) {
      steps.push(
        ddlStep(
          `alter table ${table} alter column ${columnName} drop default`,
          "drop-default",
          "ddl",
          ACCESS,
        ),
      );
    }
    steps.push({
      ...ddlStep(
        `alter table ${table} alter column ${columnName} type ${qualify(change.schema, fresh)} using ${columnName}::text::${qualify(change.schema, fresh)}`,
        "set-composite-column",
        "ddl",
        ACCESS,
      ),
      weight: "rewrite",
    });
    if (column.defaultExpression !== undefined) {
      steps.push(
        ddlStep(
          `alter table ${table} alter column ${columnName} set default ${column.defaultExpression}`,
          "set-default",
          "ddl",
          ACCESS,
        ),
      );
    }
  }
  steps.push(
    ddlStep(
      `alter type ${qualify(change.schema, change.name)} rename to ${quoteIdent(retired)}`,
      "rename-enum",
      "ddl",
      ACCESS,
    ),
    ddlStep(
      `alter type ${qualify(change.schema, fresh)} rename to ${quoteIdent(change.name)}`,
      "rename-enum",
      "ddl",
      ACCESS,
    ),
    ddlStep(`drop type ${qualify(change.schema, retired)}`, "drop-composite", "ddl", ACCESS),
  );
  return steps;
}

function swapRange(
  change: {
    readonly schema: string;
    readonly name: string;
    readonly subtype: string;
    readonly subtypeDiff?: string;
    readonly collation?: string;
    readonly multirange: string;
    readonly columns: readonly {
      readonly table: string;
      readonly schema?: string;
      readonly column: string;
      readonly defaultExpression?: string;
    }[];
  },
  types: TypeHome,
): readonly DdlStep[] {
  const fresh = `${change.name}_okm_new`;
  const retired = `${change.name}_okm_old`;
  const freshMulti = `${fresh}_multirange`;
  const parts = [`subtype = ${typeInHome(change.subtype, types)}`];
  if (change.subtypeDiff !== undefined) parts.push(`subtype_diff = ${change.subtypeDiff}`);
  if (change.collation !== undefined) parts.push(`collation = ${quoteIdent(change.collation)}`);
  parts.push(`multirange_type_name = ${qualify(change.schema, freshMulti)}`);
  const steps: DdlStep[] = [
    ddlStep(
      `create type ${qualify(change.schema, fresh)} as range (${parts.join(", ")})`,
      "create-range",
      "ddl",
      ACCESS,
    ),
  ];
  for (const column of change.columns) {
    const table = qualify(column.schema ?? change.schema, column.table);
    const columnName = quoteIdent(column.column);
    if (column.defaultExpression !== undefined) {
      steps.push(
        ddlStep(
          `alter table ${table} alter column ${columnName} drop default`,
          "drop-default",
          "ddl",
          ACCESS,
        ),
      );
    }
    steps.push({
      ...ddlStep(
        `alter table ${table} alter column ${columnName} type ${qualify(change.schema, fresh)} using ${columnName}::text::${qualify(change.schema, fresh)}`,
        "set-composite-column",
        "ddl",
        ACCESS,
      ),
      weight: "rewrite",
    });
    if (column.defaultExpression !== undefined) {
      steps.push(
        ddlStep(
          `alter table ${table} alter column ${columnName} set default ${column.defaultExpression}`,
          "set-default",
          "ddl",
          ACCESS,
        ),
      );
    }
  }
  // The old multirange keeps its name until its range is dropped, so it moves aside first.
  steps.push(
    ddlStep(
      `alter type ${qualify(change.schema, change.multirange)} rename to ${quoteIdent(`${retired}_multirange`)}`,
      "rename-enum",
      "ddl",
      ACCESS,
    ),
    ddlStep(
      `alter type ${qualify(change.schema, change.name)} rename to ${quoteIdent(retired)}`,
      "rename-enum",
      "ddl",
      ACCESS,
    ),
    ddlStep(
      `alter type ${qualify(change.schema, fresh)} rename to ${quoteIdent(change.name)}`,
      "rename-enum",
      "ddl",
      ACCESS,
    ),
    ddlStep(
      `alter type ${qualify(change.schema, freshMulti)} rename to ${quoteIdent(change.multirange)}`,
      "rename-enum",
      "ddl",
      ACCESS,
    ),
    ddlStep(`drop type ${qualify(change.schema, retired)}`, "drop-enum", "ddl", ACCESS),
  );
  return steps;
}

function dropType(object: TypeObject, schema: string): readonly DdlStep[] {
  const sql = dropObjectSql(object, schema);
  if (sql === undefined) return [];
  const kind = isComposite(object.definition)
    ? "drop-composite"
    : isDomain(object.definition)
      ? "drop-domain"
      : "drop-enum";
  // A range's multirange goes with it. PostgreSQL refuses to drop one by itself.
  return [ddlStep(sql, kind, "ddl", ACCESS)];
}

function addEnumValues(
  schema: string,
  name: string,
  before: readonly string[],
  after: readonly string[],
): readonly DdlStep[] {
  return addValueStatements(schema, name, before, after).map((sql) =>
    ddlStep(sql, "add-enum-value", "ddl", TYPE_LOCK, false),
  );
}

function addValueStatements(
  schema: string,
  name: string,
  before: readonly string[],
  after: readonly string[],
): string[] {
  const present = new Set(before);
  const statements: string[] = [];
  const type = qualify(schema, name);
  for (let index = 0; index < after.length; index += 1) {
    const label = after[index];
    if (label === undefined || present.has(label)) continue;
    let beforeNeighbor: string | undefined;
    for (let cursor = index + 1; cursor < after.length; cursor += 1) {
      const next = after[cursor];
      if (next !== undefined && present.has(next)) {
        beforeNeighbor = next;
        break;
      }
    }
    let sql = `alter type ${type} add value ${quoteLiteral(label)}`;
    if (beforeNeighbor !== undefined) {
      sql += ` before ${quoteLiteral(beforeNeighbor)}`;
    } else {
      let afterNeighbor: string | undefined;
      for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
        const previous = after[cursor];
        if (previous !== undefined && present.has(previous)) {
          afterNeighbor = previous;
          break;
        }
      }
      if (afterNeighbor !== undefined) sql += ` after ${quoteLiteral(afterNeighbor)}`;
    }
    statements.push(sql);
    present.add(label);
  }
  return statements;
}

function renameEnumValue(
  schema: string,
  name: string,
  from: string,
  to: string,
): readonly DdlStep[] {
  const type = qualify(schema, name);
  return [
    ddlStep(
      `alter type ${type} rename value ${quoteLiteral(from)} to ${quoteLiteral(to)}`,
      "rename-enum",
      "ddl",
      TYPE_LOCK,
    ),
  ];
}

function replaceEnum(
  schema: string,
  name: string,
  labels: readonly string[],
  columns: readonly {
    readonly table: string;
    readonly schema?: string;
    readonly column: string;
    readonly defaultExpression?: string;
    readonly hadDefault?: boolean;
    readonly moves?: readonly { readonly from: string; readonly to: string }[];
  }[],
): readonly DdlStep[] {
  const type = qualify(schema, name);
  const old = quoteIdent(`${name}_old`);
  const listed = labels.map((label) => quoteLiteral(label)).join(", ");
  const steps: DdlStep[] = [
    ddlStep(`alter type ${type} rename to ${old}`, "rename-enum", "ddl", ACCESS),
    ddlStep(`create type ${type} as enum (${listed})`, "recreate-enum", "ddl", ACCESS),
  ];
  for (const column of columns) {
    const table = qualify(column.schema ?? schema, column.table);
    const columnName = quoteIdent(column.column);
    // The old default has the old type, and PostgreSQL will not cast it. One
    // ALTER TABLE drops it, changes the type, and sets it again, in that order.
    const dropped = column.hadDefault === true || column.defaultExpression !== undefined;
    // A label the old type lacks cannot be written before the swap, so the
    // cast maps it: `case when "c"::text = 'old' then 'new' else "c"::text end`.
    const text = `${columnName}::text`;
    const moves = column.moves ?? [];
    const cast =
      moves.length === 0
        ? text
        : `case ${moves.map((move) => `when ${text} = ${quoteLiteral(move.from)} then ${quoteLiteral(move.to)}`).join(" ")} else ${text} end`;
    const clauses = [
      ...(dropped ? [`alter column ${columnName} drop default`] : []),
      `alter column ${columnName} type ${type} using ${cast === text ? text : `(${cast})`}::${type}`,
      ...(column.defaultExpression === undefined
        ? []
        : [`alter column ${columnName} set default ${column.defaultExpression}`]),
    ];
    steps.push(
      ddlStep(`alter table ${table} ${clauses.join(", ")}`, "set-enum-column", "ddl", ACCESS),
    );
  }
  steps.push(ddlStep(`drop type ${qualify(schema, `${name}_old`)}`, "drop-enum", "ddl", ACCESS));
  return steps;
}

function alterDomainCheck(schema: string, name: string, expression: string): readonly DdlStep[] {
  const type = qualify(schema, name);
  const current = quoteIdent(fitIdentifier(`${name}_check`));
  const upcoming = quoteIdent(fitIdentifier(`${name}_check_next`));
  return [
    ddlStep(
      `alter domain ${type} add constraint ${upcoming} check (${expression}) not valid`,
      "add-domain-check",
      "ddl",
      ACCESS,
    ),
    ddlStep(
      `alter domain ${type} validate constraint ${upcoming}`,
      "validate-domain-check",
      "ddl",
      ACCESS,
    ),
    ddlStep(`alter domain ${type} drop constraint ${current}`, "drop-domain-check", "ddl", ACCESS),
    ddlStep(
      `alter domain ${type} rename constraint ${upcoming} to ${current}`,
      "rename-domain-check",
      "ddl",
      ACCESS,
    ),
  ];
}

function dropSearchLanguage(object: SearchLanguageObject, schema: string): readonly DdlStep[] {
  const sql = dropObjectSql(object, schema);
  if (sql === undefined) return [];
  return [ddlStep(sql, "drop-search-language", "ddl", SHARE_UPDATE)];
}

function createExtension(object: ExtensionObject, schema: string): readonly DdlStep[] {
  const sql = createObjectSql(object, schema);
  if (sql === undefined) return [];
  return [ddlStep(sql, "create-extension", "ddl", ACCESS)];
}

function dropExtension(object: ExtensionObject, schema: string): readonly DdlStep[] {
  const sql = dropObjectSql(object, schema);
  if (sql === undefined) return [];
  return [ddlStep(sql, "drop-extension", "ddl", ACCESS)];
}

function moveExtension(name: string, schema: string): readonly DdlStep[] {
  return [
    ddlStep(
      `alter extension ${quoteIdent(name)} set schema ${quoteIdent(schema)}`,
      "move-extension",
      "ddl",
      ACCESS,
    ),
  ];
}

function updateExtension(name: string, version: string): readonly DdlStep[] {
  return [
    {
      ...ddlStep(
        `alter extension ${quoteIdent(name)} update to ${quoteLiteral(version)}`,
        "update-extension",
        "ddl",
        ACCESS,
      ),
      path: "unverified",
    },
  ];
}

function createRoutine(
  object: FunctionObject | TriggerObject | ViewObject | MaterializedViewObject | SequenceObject,
  schema: string,
  kind: StepKind,
  planSchema = schema,
  types?: TypeHome,
): readonly DdlStep[] {
  const functionSchema = object.kind === "trigger" ? calledSchema(object, planSchema) : schema;
  const sql = createObjectSql(object, schema, functionSchema, types);
  if (sql === undefined) return [];
  return [ddlStep(sql, kind, "ddl", ACCESS)];
}

function dropRoutine(
  object: FunctionObject | TriggerObject | ViewObject | MaterializedViewObject | SequenceObject,
  schema: string,
  kind: StepKind,
  types?: TypeHome,
): readonly DdlStep[] {
  const sql = dropObjectSql(object, schema, types);
  if (sql === undefined) return [];
  return [ddlStep(sql, kind, "ddl", ACCESS)];
}

/** `create or replace trigger` (PostgreSQL 14). It keeps the trigger and its comment. */
function replaceTrigger(
  object: TriggerObject,
  schema: string,
  planSchema: string,
  types: TypeHome,
): readonly DdlStep[] {
  const sql = createObjectSql(object, schema, calledSchema(object, planSchema), types)?.replace(
    /^create /,
    "create or replace ",
  );
  if (sql === undefined) return [];
  return [ddlStep(sql, "replace-trigger", "ddl", "SHARE ROW EXCLUSIVE")];
}

function replaceRoutine(
  sql: string,
  kind: "replace-function" | "replace-view",
): readonly DdlStep[] {
  return [
    {
      sql,
      kind,
      class: classOf(kind),
      action: "ddl",
      lock: ACCESS,
      transactional: true,
      behavior: "change",
    },
  ];
}

function policySteps(
  planned: readonly { readonly sql: string; readonly kind: StepKind }[],
  object: PolicyObject,
): readonly DdlStep[] {
  return planned.map((item) =>
    ddlStep(item.sql, item.kind, "ddl", ACCESS, true, [object.identity.parent.name]),
  );
}

function privilegeSteps(
  phase: "revoke" | "prepare" | "grant",
  before: readonly CatalogObject[],
  after: readonly CatalogObject[],
  schema: string,
  recreated: readonly string[],
  types: TypeHome,
): readonly DdlStep[] {
  const planned = privilegeSql(before, after, schema, new Set(recreated), types);
  const statements =
    phase === "revoke" ? planned.revoke : phase === "prepare" ? planned.prepare : planned.grant;
  return statements.map((item) => ddlStep(item.sql, item.kind, "ddl", ACCESS));
}

function requiredColumn(column: ColumnObject): boolean {
  const definition = column.definition;
  return (
    !definition.nullable &&
    definition.defaultExpression === undefined &&
    definition.identity === undefined &&
    definition.generated === undefined
  );
}

function alterColumn(
  before: ColumnObject,
  after: ColumnObject,
  schema: string,
  catalogs: readonly Catalog[],
  types: TypeHome,
): readonly DdlStep[] {
  const steps: DdlStep[] = [];
  const recast = columnRecast(before, after, catalogs);
  const statements = alterColumnSql(before, after, schema, types, recast);
  const kinds = columnAlterKinds(before, after, recast);
  for (let index = 0; index < statements.length; index += 1) {
    const sql = statements[index];
    const kind = kinds[index];
    if (sql === undefined || kind === undefined) continue;
    if (kind === "set-not-null") {
      for (const item of notNullSteps(after, schema, catalogs)) {
        steps.push({
          ...ddlStep(item.sql, item.kind, item.action, item.lock, item.transactional),
          safeRewrite: true,
        });
      }
      continue;
    }
    const step = ddlStep(sql, kind, "ddl", kind === "validate-constraint" ? SHARE_UPDATE : ACCESS);
    if (kind === "set-column-type" || kind === "set-generated") {
      const stored = after.definition.generated?.stored !== false;
      const keeps =
        kind === "set-column-type" &&
        before.definition.collation === after.definition.collation &&
        after.definition.generated === undefined &&
        typeChangeKeepsStorage(before.definition.dataType, after.definition.dataType);
      steps.push(
        (kind === "set-generated" && !stored) || keeps ? step : { ...step, weight: "rewrite" },
      );
      continue;
    }
    steps.push(step);
  }
  const identitySql = identityChangeSql(before, after, schema);
  const identity = identityKind(before, after);
  if (identitySql !== undefined && identity !== undefined) {
    steps.push(ddlStep(identitySql, identity, "ddl", ACCESS));
  }
  return steps;
}

/** How a change between the types of the two catalogs has to be written. */
function columnRecast(
  before: ColumnObject,
  after: ColumnObject,
  catalogs: readonly Catalog[],
): ColumnRecast {
  const from = before.definition.dataType;
  const to = after.definition.dataType;
  const left = declaredType(catalogs[0], from);
  const right = declaredType(catalogs.at(-1), to);
  // A domain casts the way its base does. An enum, a composite, and a range do not.
  const distinct = [left, right].some(
    (definition) => definition !== undefined && !isDomain(definition),
  );
  if (from === to || !distinct) return { throughText: false, resetDefault: false };
  return {
    throughText: left !== undefined && right !== undefined,
    resetDefault: before.definition.defaultExpression !== undefined,
  };
}

/** The managed type a column's data type names, itself or as a multirange. */
function declaredType(catalog: Catalog | undefined, dataType: string): TypeDefinition | undefined {
  const name = dataType.replace(/(?:\[\])+$/, "");
  for (const object of catalog?.objects ?? []) {
    if (object.kind !== "type") continue;
    const definition = object.definition;
    if (object.identity.name === name) return definition;
    if (isRange(definition) && definition.multirange === name) return definition;
  }
  return undefined;
}

function columnAlterKinds(
  before: ColumnObject,
  after: ColumnObject,
  recast: ColumnRecast,
): readonly StepKind[] {
  const kinds: StepKind[] = [];
  if (recast.resetDefault && after.definition.defaultExpression === undefined) {
    kinds.push("drop-default");
  }
  if (
    before.definition.dataType !== after.definition.dataType ||
    before.definition.collation !== after.definition.collation
  ) {
    kinds.push("set-column-type");
  }
  const left = before.definition.generated;
  const right = after.definition.generated;
  if (
    left !== undefined &&
    right !== undefined &&
    left.stored === right.stored &&
    left.expression !== right.expression
  ) {
    kinds.push("set-generated");
  }
  if (before.definition.nullable !== after.definition.nullable) {
    kinds.push(after.definition.nullable ? "drop-not-null" : "set-not-null");
  }
  if (validatesNotNull(before, after)) kinds.push("validate-constraint");
  if (
    !recast.resetDefault &&
    before.definition.defaultExpression !== after.definition.defaultExpression
  ) {
    kinds.push(after.definition.defaultExpression === undefined ? "drop-default" : "set-default");
  }
  return kinds;
}

function identityKind(before: ColumnObject, after: ColumnObject): StepKind | undefined {
  const next = after.definition.identity;
  const previous = before.definition.identity;
  if ((previous === undefined) === (next === undefined) && previous?.always === next?.always) {
    return undefined;
  }
  if (next === undefined) return "drop-identity";
  if (previous === undefined) return "add-identity";
  return next.always ? "set-identity-always" : "set-identity-by-default";
}

function identityChangeSql(
  before: ColumnObject,
  after: ColumnObject,
  schema: string,
): string | undefined {
  const next = after.definition.identity;
  const previous = before.definition.identity;
  if ((previous === undefined) === (next === undefined) && previous?.always === next?.always) {
    return undefined;
  }
  const table = qualify(schema, after.identity.parent.name);
  const name = quoteIdent(after.identity.name);
  if (next === undefined) return `alter table ${table} alter column ${name} drop identity`;
  if (previous === undefined) {
    const generated = next.always ? "always" : "by default";
    const parts = [
      next.start === undefined ? "" : `start with ${next.start}`,
      next.increment === undefined ? "" : `increment by ${next.increment}`,
      next.min === undefined ? "" : `minvalue ${next.min}`,
      next.max === undefined ? "" : `maxvalue ${next.max}`,
      next.cache === undefined ? "" : `cache ${next.cache}`,
      next.cycle === true ? "cycle" : "",
    ].filter((part) => part.length > 0);
    const options = parts.length === 0 ? "" : ` (${parts.join(" ")})`;
    return `alter table ${table} alter column ${name} add generated ${generated} as identity${options}`;
  }
  return `alter table ${table} alter column ${name} set generated ${next.always ? "always" : "by default"}`;
}

function swapCheck(
  schema: string,
  tableName: string,
  name: string,
  expression: string,
  kind: "narrow-check" | "widen-check",
): readonly DdlStep[] {
  const table = qualify(schema, tableName);
  const constraint = quoteIdent(name);
  return [
    ddlStep(`alter table ${table} drop constraint ${constraint}`, kind, "ddl", ACCESS),
    ddlStep(
      `alter table ${table} add constraint ${constraint} check (${expression}) not valid`,
      kind,
      "ddl",
      ACCESS,
    ),
    // Its own committed step: the lock the drop and the add took ends before the scan starts.
    ddlStep(
      `alter table ${table} validate constraint ${constraint}`,
      kind,
      "ddl",
      SHARE_UPDATE,
      false,
    ),
  ];
}

function rewriteValues(
  change: Extract<LogicalChange, { readonly op: "rewrite-values" }>,
): readonly DdlStep[] {
  const qualified = qualify(change.schema, change.table);
  const column = quoteIdent(change.column);
  const value = change.to === null ? "null" : quoteLiteral(change.to);
  const compare = change.cast ? `${column}::text` : column;
  const sql = `update ${qualified} set ${column} = ${value} where ${compare} = ${quoteLiteral(change.from)} and ${change.predicate}`;
  return [
    {
      ...ddlStep(sql, change.kind, "backfill", ROW, false),
      backfill: { table: qualified, key: change.key, batch: change.batch },
    },
  ];
}
