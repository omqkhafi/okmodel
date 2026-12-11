/**
 * One schema that touches every emitter that spells a name, built under any casing.
 *
 * The keys use acronyms and digits on purpose: `tenantID`, `emailURL`,
 * `line2Text`. `n()` is what the compiler must produce, so the fixture can write
 * the SQL names a function body, a trigger, or a view query needs.
 */

import { fn, trigger, triggerType } from "../src/dialects/pg/fn/index.js";
import { caseName, type Casing } from "../src/dialects/pg/casing.js";
import { index, one, schema, sql as sqlText, table, t } from "../src/dialects/pg/index.js";
import { materializedView, view } from "../src/dialects/pg/view/index.js";
import { archivable, sortable, timestamps } from "../src/runtime/traits/index.js";
import { columnTenancy, global, rlsTenancy, via } from "../src/runtime/tenancy/index.js";

/**
 * The SQL spelling of a key under `casing`.
 *
 * @param casing - Schema casing
 * @param key - TypeScript key
 * @returns What the compiler writes
 */
export function spell(casing: Casing | undefined, key: string): string {
  return casing === undefined ? key : caseName(casing, key);
}

/**
 * Column-tenancy schema with path tenancy, traits, and every derived name.
 *
 * @param casing - Schema casing, or `undefined` for keys as written
 * @returns The built schema
 */
export function columnFixture(casing: Casing | undefined) {
  const n = (key: string): string => spell(casing, key);
  const orgUnits = table(
    "orgUnits",
    {
      id: t.id({ supplied: true }),
      displayName: t.text(),
      apiURL: t.text().nullable(),
    },
    { traits: [timestamps({ enforce: "trigger" })] },
  );
  const userAccounts = table(
    "userAccounts",
    {
      id: t.id({ supplied: true }),
      orgUnitID: t.uuid().references("orgUnits"),
      emailURL: t.text(),
      line2Text: t.text().nullable(),
      status: t.enum("account_status", ["on", "off"]),
      score: t.domain("positive_score", t.integer(), sqlText`VALUE > 0`),
    },
    {
      traits: [archivable({ cascade: ["accountNotes"] })],
      unique: { byEmail: ["emailURL"] },
      indexes: (columns) => [index(columns.orgUnitID, columns.emailURL), index(columns.line2Text)],
      checks: {
        score_positive: (columns) => sqlText`${columns.score} > 0`,
      },
    },
  );
  const accountNotes = table(
    "accountNotes",
    {
      id: t.id({ supplied: true }),
      accountID: t.uuid().references("userAccounts"),
      htmlBody: t.text(),
    },
    { traits: [archivable()] },
  );
  const taskItems = table(
    "taskItems",
    {
      id: t.id({ supplied: true }),
      unitID: t.uuid().references("orgUnits"),
      htmlTitle: t.text(),
    },
    {
      tenancy: via("unit"),
      relations: { unit: one("orgUnits", "unitID") },
    },
  );
  const boardCards = table(
    "boardCards",
    {
      id: t.id({ supplied: true }),
      laneID: t.text(),
      label: t.text(),
    },
    { traits: [sortable("laneID")] },
  );
  const auditEntries = table(
    "auditEntries",
    {
      entryID: t.identity(),
      note: t.text(),
    },
    { tenancy: global("audit rows belong to nobody") },
  );
  const statusCodes = table(
    "statusCodes",
    { codeID: t.text().primaryKey(), label: t.text() },
    {
      tenancy: global("lookup rows are shared"),
      requiredRows: {
        key: "codeID",
        rows: [
          { codeID: "ok", label: "Fine" },
          { codeID: "bad", label: "Broken" },
        ],
      },
    },
  );
  const stamp = fn("stamp_unit", {
    returns: triggerType,
    language: "plpgsql",
    body: sqlText`begin new."${n("displayName")}" = upper(new."${n("displayName")}"); return new; end`,
    dependsOn: [{ table: orgUnits, column: n("displayName") }],
  });
  return schema({
    ...(casing === undefined ? {} : { casing }),
    tenancy: columnTenancy({ key: "tenantID", type: "uuid" }),
    tables: [
      orgUnits,
      userAccounts,
      accountNotes,
      taskItems,
      boardCards,
      auditEntries,
      statusCodes,
    ],
    functions: [stamp],
    triggers: [
      trigger("org_units_stamp", {
        on: orgUnits,
        timing: "before",
        events: ["update"],
        level: "row",
        updateOf: [n("displayName")],
        calls: stamp,
      }),
    ],
    views: [
      view(
        "status_list",
        { tables: [statusCodes], tenancy: global("lookup rows are shared") },
        (q) => q.statusCodes.find({ select: ["codeID", "label"] }),
      ),
      view("account_emails", { tables: [] }, (q) =>
        q.sql({
          columns: [
            { name: n("emailURL"), type: t.text() },
            { name: n("tenantID"), type: t.uuid() },
          ],
          query: sqlText`select "${n("emailURL")}", "${n("tenantID")}" from "${n("userAccounts")}"`,
        }),
      ),
      materializedView("unit_names", { tables: [] }, (q) =>
        q.sql({
          columns: [
            { name: n("displayName"), type: t.text() },
            { name: n("tenantID"), type: t.uuid() },
          ],
          query: sqlText`select "${n("displayName")}", "${n("tenantID")}" from "${n("orgUnits")}"`,
        }),
      ),
    ],
  });
}

/**
 * Row-level-security schema: policies on a table with acronym and digit keys.
 *
 * @param casing - Schema casing, or `undefined` for keys as written
 * @returns The built schema
 */
export function rlsFixture(casing: Casing | undefined) {
  const notes = table("userNotes", {
    id: t.id({ supplied: true }),
    bodyHTML: t.text(),
    line1Text: t.text().nullable(),
  });
  return schema({
    ...(casing === undefined ? {} : { casing }),
    tenancy: rlsTenancy({ key: "tenantID", type: "uuid" }),
    tables: [notes],
  });
}
