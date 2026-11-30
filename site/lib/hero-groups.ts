/**
 * The groups of the homepage hero and the scenarios in each, in tab order.
 * Group membership is written here and nowhere else: a scenario spec does not
 * name its group. This module imports nothing, so the client stage can read it
 * without pulling in the derived output.
 */

export const HERO_GROUPS = [
  {
    id: "safe",
    label: "Safe by default",
    ids: ["noLimit", "writeFilter", "defaultLimits", "hiddenRead"],
  },
  {
    id: "read",
    label: "Read",
    ids: ["include", "page", "aggregate", "search", "tree", "jsonPath"],
  },
  {
    id: "migrate",
    label: "Migrate safely",
    ids: [
      "column",
      "required",
      "unique",
      "foreignKey",
      "index",
      "rename",
      "picklist",
      "dropTable",
      "typeWiden",
      "enumValue",
    ],
  },
  {
    id: "model",
    label: "Model",
    ids: ["timestamps", "archive", "archived", "enum", "view", "generated", "rangeType"],
  },
  {
    id: "tenancy",
    label: "Tenancy and access",
    ids: ["tenant", "scoped", "rls", "roles"],
  },
  {
    id: "native",
    label: "Postgres native",
    ids: ["partition", "exclusion", "eventTrigger", "extension"],
  },
  {
    id: "production",
    label: "Production",
    ids: ["doctorProduction", "drift", "migrateCheck", "heavyPlan"],
  },
  {
    id: "adopt",
    label: "Adopt",
    ids: ["pull", "baseline", "fromDrizzle"],
  },
] as const satisfies ReadonlyArray<{
  readonly id: string;
  readonly label: string;
  readonly ids: ReadonlyArray<string>;
}>;

/** Stable id of a group. Also the CSS tone suffix. */
export type HeroGroupId = (typeof HERO_GROUPS)[number]["id"];

/** Stable id of a scenario. */
export type HeroScenarioId = (typeof HERO_GROUPS)[number]["ids"][number];

/**
 * The group a scenario sits in.
 *
 * @param id - Scenario id
 */
export function groupOf(id: HeroScenarioId): HeroGroupId {
  const group = HERO_GROUPS.find((item) => (item.ids as ReadonlyArray<string>).includes(id));
  if (group === undefined) throw new Error(`scenario ${id} is in no hero group`);
  return group.id;
}
