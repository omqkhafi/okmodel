/**
 * Refusals for index methods an extension object had in 0.11.
 *
 * `pgTrgm().gin(column)`, `.gist(column)`, `hstore().gin`, `.gist`, and
 * `ltree().gist` were replaced by one spelling: `index(column.ops(opclass)).using(method)`
 * with the `ops` constant on the extension. The types no longer carry the methods.
 * A JavaScript caller who still writes one gets OKM1120 here, not a raw `TypeError`
 * (decision:schema-and-ddl-one-spelling). Only the extension modules import this file.
 */

import { OkmError } from "../../../contracts/error.js";

/**
 * Methods that throw OKM1120 and name the `ops` form.
 *
 * @param owner - The call that made the object, such as `pgTrgm()`
 * @param methods - Access methods the object used to have as methods
 * @returns One throwing function per method, to spread into the extension object
 */
export function removedIndexMethods(
  owner: string,
  methods: readonly ("gin" | "gist")[],
): Readonly<Record<string, () => never>> {
  const stubs: Record<string, () => never> = {};
  for (const method of methods) {
    const form = `index(column.ops(${owner}.ops.${method})).using("${method}")`;
    stubs[method] = () => {
      throw new OkmError("OKM1120", `${owner}.${method}() was removed. Write ${form}.`, {
        fix: { summary: `Write ${form}.`, suggestion: form },
      });
    };
  }
  return stubs;
}
