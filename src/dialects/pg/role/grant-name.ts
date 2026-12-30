/**
 * How a grant names a function: `since(integer,numeric(10,2))`.
 *
 * The name is one string in the catalog, and its hash covers it. This file is the one place that
 * writes it and the one place that takes it apart.
 */

import type { FunctionIdentity } from "../../../contracts/catalog/types.js";

/** The parts of a grant name. */
type RoutineName = Pick<FunctionIdentity, "name" | "argTypes">;

/**
 * The name a grant gives a function.
 *
 * @param routine - The function's name and argument types, as its identity holds them
 */
export function routineGrantName(routine: RoutineName): string {
  return `${routine.name}(${routine.argTypes.join(",")})`;
}

/**
 * Takes a grant's name for a function apart.
 *
 * The arguments are the last group of parentheses, read from its end, so `varchar(20)` keeps its
 * length and `numeric(10,2)` its comma. A quoted name keeps every character. Each type keeps its
 * text, so the parts are the function's identity again.
 *
 * @param text - `name(type,type)`. A name with no parentheses is a function with no arguments
 */
export function readRoutineGrant(text: string): RoutineName {
  const argTypes: string[] = [];
  let end = text.length - 1;
  let depth = 0;
  let quoted = false;
  for (let index = end - 1; text.endsWith(")") && index >= 0; index -= 1) {
    const char = text[index];
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if (char === ")") depth += 1;
    else if (char === "(" && depth > 0) depth -= 1;
    else if (depth === 0 && (char === "," || char === "(")) {
      argTypes.unshift(text.slice(index + 1, end));
      end = index;
      if (char === ",") continue;
      const name = text.slice(0, index);
      return { name, argTypes: argTypes.length === 1 && argTypes[0] === "" ? [] : argTypes };
    }
  }
  return { name: text, argTypes: [] };
}
