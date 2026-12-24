/**
 * Plain data behind an `okmodel/expr` value.
 *
 * `okmodel/migrate` prints it. The helpers on `okmodel/expr` are the public way
 * to build one. This union is plumbing.
 */

import type { CallMark } from "../fn/call-mark.js";
import type { CastTypes, Cond, ExtractField, SettingTypes } from "./index.js";

type CastTo = keyof CastTypes;
type SettingType = keyof SettingTypes;

/** What the node is. Printed to SQL by `okmodel/migrate`. */
export type Node =
  | { readonly k: "col"; readonly name: string }
  | { readonly k: "field"; readonly e: Node; readonly name: string }
  | { readonly k: "lit"; readonly v: string | number | bigint | boolean | null }
  | {
      readonly k: "op";
      readonly op: "+" | "-" | "*" | "/" | "%";
      readonly a: Node;
      readonly b: Node;
    }
  | {
      readonly k: "fn";
      readonly name:
        | "lower"
        | "upper"
        | "length"
        | "coalesce"
        | "nullif"
        | "now"
        | "to_tsvector"
        | "setweight"
        | "isempty"
        | "range_agg";
      readonly args: readonly Node[];
    }
  | {
      readonly k: "range";
      readonly a: Node;
      readonly b: Node;
      readonly bounds: string;
      readonly ctor: string;
    }
  | { readonly k: "concat"; readonly args: readonly Node[] }
  | { readonly k: "cast"; readonly e: Node; readonly to: CastTo }
  | { readonly k: "json"; readonly e: Node; readonly key: string }
  | { readonly k: "extract"; readonly field: ExtractField; readonly e: Node }
  | { readonly k: "tz"; readonly e: Node; readonly zone: string }
  | {
      readonly k: "case";
      readonly branches: readonly (readonly [Cond, Node])[];
      readonly otherwise: Node;
    }
  | { readonly k: "setting"; readonly name: string; readonly type: SettingType }
  | { readonly k: "and"; readonly parts: readonly (Cond | Node)[] }
  | { readonly k: "or"; readonly parts: readonly (Cond | Node)[] }
  | { readonly k: "user" }
  | {
      readonly k: "call";
      readonly name: string;
      /** The SQL type of a result builder that is an array, such as `text[]`. */
      readonly array?: string;
      /** The getter a signed handle names, kept by `includes()` so a policy links to it. */
      readonly mark?: CallMark;
    }
  | { readonly k: "includes"; readonly list: Node; readonly value: Node };
