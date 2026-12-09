/**
 * Undocumented entry for `okmodel/internal`.
 *
 * No stability promise. Dialect authors and the sibling entries import these.
 * Application code imports `table` and `index` from `okmodel/pg`, not the
 * catalog builders here. Plumbing that only tooling reads lives on this entry
 * and not on `okmodel/expr`, `okmodel/event`, or `okmodel/fn`.
 *
 * @internal
 */

/** @internal */
export {
  BUILT_KINDS,
  CATALOG_VERSION,
  KIND_OPERATIONS,
  OBJECT_KINDS,
  OBJECT_OPERATIONS,
  OWNERS,
  POSTGRES_IDENTIFIER_MAX_BYTES,
  assertIdentifier,
  assertNamespace,
  catalogError,
  column,
  constraint,
  deterministicName,
  fitIdentifier,
  identityKey,
  identityLabel,
  identifierLimitApplies,
  index,
  isReservedIdentifier,
  nearestName,
  resolveNamespace,
  sameNamespace,
  sameRef,
  sequence,
  sha256,
  staticNamespace,
  table,
  templateNamespace,
  throwNamed,
  utf8ByteLength,
  type AnchoredIdentity,
  type BuiltKind,
  type Catalog,
  type CatalogEnvelope,
  type CatalogObject,
  type ColumnDefinition,
  type ColumnInput,
  type ColumnObject,
  type ConstraintDefinition,
  type ConstraintInput,
  type ConstraintKind,
  type ConstraintObject,
  type DefaultPrivilegeIdentity,
  type DependencyEdge,
  type ExtensionIdentity,
  type FunctionIdentity,
  type GrantIdentity,
  type GrantObjectRef,
  type IndexDefinition,
  type IndexInput,
  type IndexObject,
  type NamePurpose,
  type Namespace,
  type NamespaceIdentity,
  type ObjectIdentity,
  type ObjectKind,
  type ObjectOperation,
  type ObjectRef,
  type Owner,
  type PartitionMethod,
  type Provenance,
  type ReferentialAction,
  type RoleIdentity,
  type SequenceDefinition,
  type SequenceInput,
  type SequenceObject,
  type TableDefinition,
  type TableInput,
  type TableObject,
  type TableStorage,
} from "../contracts/internal.js";

/** @internal */
export { COMMAND_TAGS, resolveRoleTokens } from "./pg/event/tags.js";
/** @internal */
export { EXPR_AS, isExpr, nodeOf } from "./pg/expr/brand.js";
/** @internal */
export type { Node } from "./pg/expr/node.js";
/** @internal */
export { registeredRoutines } from "./pg/fn/registry.js";
