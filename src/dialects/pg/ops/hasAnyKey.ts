import { tag, type HasAnyKey } from "../operators.js";

/**
 * jsonb key existence for any of `keys`. Compiled as the `?|` operator, so a GIN index on the column serves it.
 *
 * @param keys - Object keys
 * @returns A tagged operator
 */
export function hasAnyKey(keys: readonly string[]): HasAnyKey {
  return tag("hasAnyKey", keys);
}
