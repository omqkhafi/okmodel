import { tag, type HasKey } from "../operators.js";

/**
 * jsonb key existence. Compiled as the `?` operator, so a GIN index on the column serves it.
 *
 * @param key - Object key
 * @returns A tagged operator
 */
export function hasKey(key: string): HasKey {
  return tag("hasKey", key);
}
