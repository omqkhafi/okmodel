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
 *
 * Every statement of the step is read, and an `ALTER TABLE` is read one
 * action at a time. A `DO` block and dynamic SQL (`execute`) are not read:
 * the header is a claim about the SQL apply can read.
 */

import { classFromStatement } from "../../dialects/ddl.js";
import { strictestClass, type MigrationClass, type StepKind } from "../../dialects/step-class.js";
import { sqlStatements } from "./sql-lex.js";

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
 * @returns The strictest of the file's class and the class of each statement, or the file's class when the SQL does not decide
 */
export function actedClass(step: ClassifiedStep): MigrationClass {
  if (step.kind === "raw-sql" && step.class === "unclassified") return step.class;
  const classes = sqlStatements(step.sql).flatMap((statement) => {
    const own = classFromStatement(statement, step.kind);
    return own === undefined ? [] : [own];
  });
  return strictestClass([step.class, ...classes]);
}
