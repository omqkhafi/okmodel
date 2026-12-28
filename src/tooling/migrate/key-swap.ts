/**
 * The plan for a changed primary key or `unique` on a table that exists.
 *
 * The old constraint is not dropped where the plan drops everything else. The new
 * index is built concurrently under a temporary name while the old key still
 * refuses duplicates. After the builds, one transaction drops the foreign keys
 * that read the old key, swaps each table's constraints in one `alter table`, and
 * then makes the changes PostgreSQL refuses while the old key stands: dropping
 * `not null` on its columns, and dropping them.
 *
 * A key stays on the old path, dropped first, when its replacement is
 * `without overlaps`, which cannot take over an index, when the plan drops and
 * adds one of its columns again, when another object the plan creates takes its
 * name, when its definition did not change and only its column did, and when a
 * foreign key that stays reads it: PostgreSQL refuses that drop, and refusing it
 * first leaves no index behind.
 */

import { fitIdentifier } from "../../contracts/catalog/identifier.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import type {
  CatalogObject,
  ColumnObject,
  ConstraintObject,
  TableObject,
} from "../../contracts/catalog/types.js";
import { ddlStep } from "../../dialects/ddl-step.js";
import { qualify } from "../../dialects/pg/ddl.js";
import { addKeyAction, dropKeyAction, isKey, sameKey } from "../../dialects/pg/key-swap.js";
import type { PlanStep } from "./plan.js";
import { canonicalTypeName } from "../../dialects/type-name.js";

export { isKey };

/** What the plan holds back for the swap, by identity key. */
export type KeySwaps = {
  /** Old keys. The swap drops them. */
  readonly held: ReadonlySet<string>;
  /** New keys, with the name each index is built under. */
  readonly built: ReadonlyMap<string, string>;
  /** Foreign keys that read a held key. Their drop waits for the builds. */
  readonly foreignKeys: ReadonlySet<string>;
  /** Columns whose drop would take a held key or its foreign key with it. */
  readonly columns: ReadonlySet<string>;
  /** Columns of held keys. `drop not null` on one waits for the swap. */
  readonly keyColumns: ReadonlySet<string>;
  /** Whether a foreign key the plan adds waits until the swap has run. */
  waits(object: CatalogObject): boolean;
  /**
   * One `alter table` for each table whose keys swap.
   *
   * `adopt` answers for a key of a table that is already partitioned: its statements follow the
   * drop, in the same transaction, and no `using index` names the parent.
   */
  statements(
    schemaOf: (table: string) => string,
    adopt: (next: ConstraintObject) => readonly PlanStep[] | undefined,
  ): readonly PlanStep[];
};

type Input = {
  readonly beforeBy: ReadonlyMap<string, CatalogObject>;
  readonly afterBy: ReadonlyMap<string, CatalogObject>;
  readonly dropKeys: ReadonlySet<string>;
  readonly createKeys: ReadonlySet<string>;
  readonly alters: readonly { readonly before: ColumnObject; readonly after: ColumnObject }[];
  /** Tables that become partitioned. The conversion swaps their keys itself. */
  readonly converting: readonly TableObject[];
};

type TableSwap = {
  readonly table: string;
  readonly old: ConstraintObject[];
  readonly next: ConstraintObject[];
};

/**
 * Finds the keys a plan changes, and what has to wait for them.
 *
 * @param input - Both catalogs by identity, and what the plan drops, creates, and alters
 */
export function planKeySwaps(input: Input): KeySwaps {
  const { beforeBy, afterBy, dropKeys, createKeys } = input;
  const keysIn = (
    keys: ReadonlySet<string>,
    source: ReadonlyMap<string, CatalogObject>,
  ): ConstraintObject[] =>
    [...keys].flatMap((key) => {
      const object = source.get(key);
      return object?.kind === "constraint" && isKey(object) ? [object] : [];
    });
  const dropped = keysIn(dropKeys, beforeBy);
  const created = keysIn(createKeys, afterBy);
  const recreated = (key: string): boolean => dropKeys.has(key) && createKeys.has(key);

  // The key that replaces an old one: the same name, or the table's primary key.
  const counterpart = (old: ConstraintObject): ConstraintObject | undefined =>
    created.find((next) => tableOf(next) === tableOf(old) && sameName(next, old)) ??
    created.find(
      (next) =>
        tableOf(next) === tableOf(old) &&
        next.definition.constraintKind === "primaryKey" &&
        old.definition.constraintKind === "primaryKey",
    );
  // A name the plan gives to something else has to be free before that is created.
  const nameTaken = (old: ConstraintObject): boolean =>
    [...createKeys].some((key) => {
      const object = afterBy.get(key);
      if (object?.kind !== "index" && object?.kind !== "constraint") return false;
      if (object.identity.name !== old.identity.name) return false;
      return object.kind !== "constraint" || !isKey(object) || tableOf(object) !== tableOf(old);
    });

  // A foreign key the plan keeps, over columns that no other key it keeps holds.
  const stillRead = (old: ConstraintObject): boolean => {
    const kept = [...beforeBy].flatMap(([key, object]) =>
      object.kind === "constraint" && !dropKeys.has(key) ? [object] : [],
    );
    const columns = old.definition.columns;
    const reads = kept.some((object) => {
      const target = object.definition.references;
      return (
        target !== undefined &&
        identityKey({ kind: "table", ...target.parent }) === tableOf(old) &&
        sameColumns(columns, target.columns)
      );
    });
    return (
      reads &&
      !kept.some(
        (object) =>
          isKey(object) &&
          tableOf(object) === tableOf(old) &&
          sameColumns(columns, object.definition.columns),
      )
    );
  };

  const unchanged = new Set<string>();
  const candidates = dropped.filter((old) => {
    const next = counterpart(old);
    if (next !== undefined && sameName(next, old) && sameKey(old, next)) {
      unchanged.add(identityKey(next.identity));
      return false;
    }
    if (next?.definition.withoutOverlaps === true || nameTaken(old) || stillRead(old)) return false;
    return !old.definition.columns.some((column) => recreated(columnKey(old, column)));
  });
  const apart = new Set(input.converting.map((table) => identityKey(table.identity)));
  const swaps = new Map<string, TableSwap>();
  for (const next of created) {
    if (next.definition.withoutOverlaps === true) continue;
    if (unchanged.has(identityKey(next.identity))) continue;
    const table = tableOf(next);
    if (apart.has(table) || dropKeys.has(table) || createKeys.has(table)) continue;
    const old = candidates.filter((item) => tableOf(item) === table);
    if (old.length === 0) continue;
    const swap = swaps.get(table) ?? { table, old, next: [] };
    swap.next.push(next);
    swaps.set(table, swap);
  }

  const held = new Set<string>();
  const built = new Map<string, string>();
  const keyColumns = new Set<string>();
  for (const swap of swaps.values()) {
    for (const old of swap.old) {
      held.add(identityKey(old.identity));
      for (const column of old.definition.columns) keyColumns.add(columnKey(old, column));
    }
    for (const next of swap.next) {
      built.set(identityKey(next.identity), fitIdentifier(`${next.identity.name}_okmnew`));
    }
  }
  const columns = new Set(
    [...keyColumns].filter((key) => dropKeys.has(key) && !createKeys.has(key)),
  );

  const retyped = new Set(
    input.alters
      .filter(
        (item) =>
          canonicalTypeName(item.before.definition.dataType) !==
          canonicalTypeName(item.after.definition.dataType),
      )
      .map((item) => identityKey(item.after.identity)),
  );
  const foreignKeys = new Set<string>();
  for (const key of dropKeys) {
    const object = beforeBy.get(key);
    if (object?.kind !== "constraint") continue;
    const target = object.definition.references;
    if (target === undefined) continue;
    const reads = swaps
      .get(identityKey({ kind: "table", ...target.parent }))
      ?.old.some((old) => sameColumns(old.definition.columns, target.columns));
    if (reads !== true) continue;
    const own = object.definition.columns.map((column) => columnKey(object, column));
    const referenced = target.columns.map((column) =>
      identityKey({ kind: "column", parent: target.parent, name: column }),
    );
    // A type change needs the foreign key gone before it, and so does a column added again.
    if ([...own, ...referenced].some((item) => retyped.has(item) || recreated(item))) continue;
    foreignKeys.add(key);
    for (const item of own) if (dropKeys.has(item)) columns.add(item);
  }

  return {
    held,
    built,
    foreignKeys,
    columns,
    keyColumns,
    waits(object) {
      if (object.kind !== "constraint") return false;
      const target = object.definition.references;
      if (target === undefined) return false;
      return (
        swaps.has(identityKey({ kind: "table", ...target.parent })) ||
        foreignKeys.has(identityKey(object.identity))
      );
    },
    statements(schemaOf, adopt) {
      return [...swaps.values()].flatMap((swap) => {
        const name = swap.old[0]?.identity.parent.name ?? "";
        const actions = swap.old.map((old) => dropKeyAction(old.identity.name));
        const after: PlanStep[] = [];
        for (const next of swap.next) {
          const partitioned = adopt(next);
          if (partitioned !== undefined) {
            after.push(...partitioned);
            continue;
          }
          const index = built.get(identityKey(next.identity)) ?? next.identity.name;
          actions.push(addKeyAction(next, next.identity.name, index));
        }
        // The step drops a constraint, so it keeps the class of a drop.
        const dropped = ddlStep(
          `alter table ${qualify(schemaOf(name), name)} ${actions.join(", ")}`,
          "drop-constraint",
          "ddl",
          "ACCESS EXCLUSIVE",
        );
        return [dropped, ...after];
      });
    },
  };
}

/** Identity key of the table a constraint is on. */
function tableOf(constraint: ConstraintObject): string {
  return identityKey({ kind: "table", ...constraint.identity.parent });
}

function columnKey(constraint: ConstraintObject, column: string): string {
  return identityKey({ kind: "column", parent: constraint.identity.parent, name: column });
}

function sameName(left: ConstraintObject, right: ConstraintObject): boolean {
  return left.identity.name === right.identity.name;
}

function sameColumns(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((column) => right.includes(column));
}
