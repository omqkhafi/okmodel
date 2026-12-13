/**
 * The class apply acts on.
 *
 * The class stored on the step stays the file's line, so `okm migrate verify`
 * can still see a hand-edited `expand`. Apply uses the stronger of that line
 * and the SQL, including an explicit `-- kind: raw-sql`. A statement the
 * classifier cannot decide keeps the file's class. A step with no class line
 * is stored as unclassified `raw-sql` and stays unclassified. This module
 * does not import the planner: the runner already sits on the other side of
 * that import.
 */

import { classFromStatement } from "../../dialects/ddl.js";
import { strictestClass, type MigrationClass, type StepKind } from "../../dialects/step-class.js";

/** A parsed step {@link actedClass} can read. */
type ClassifiedStep = {
  readonly sql: string;
  readonly class: MigrationClass;
  readonly kind?: StepKind;
};

/**
 * The class policy and history use for one step.
 *
 * @param step - One parsed step
 * @returns The stronger of the file's class and the SQL, or the file's class when the SQL does not decide
 */
export function actedClass(step: ClassifiedStep): MigrationClass {
  if (step.kind === "raw-sql" && step.class === "unclassified") return step.class;
  const fromSql = classFromStatement(step.sql, step.kind);
  if (fromSql === undefined) return step.class;
  return strictestClass([step.class, fromSql]);
}
