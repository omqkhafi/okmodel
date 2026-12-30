/**
 * One spelling for a SQL type name in a diff (D191).
 *
 * The catalog keeps the spelling the schema wrote. Introspection keeps
 * `format_type`. Both sides of a comparison pass through here, so
 * `timestamptz` and `timestamp with time zone` are one type. A different
 * length, precision, or type stays different. An unknown name is returned
 * as written.
 *
 * The planner and the view seal import this file. It does not import `dialects/pg`.
 */

/**
 * Maps a schema spelling or a `format_type` spelling to the long form.
 *
 * Modifiers stay. `varchar(20)[]` becomes `character varying(20)[]`. An
 * array has one rank here: PostgreSQL does not track dimensions, so
 * `integer[][]` and `integer[]` are one type in a diff.
 *
 * @param typeName - Type name from a catalog definition
 * @returns The Postgres long spelling
 */
export function canonicalTypeName(typeName: string): string {
  const suffix = arraySuffix(typeName);
  const scalar = suffix.length === 0 ? typeName : typeName.slice(0, -suffix.length);
  return canonicalScalar(scalar) + (suffix.length === 0 ? "" : "[]");
}

/** A quoted name, or the length, precision, or scale after a type name. */
const MODIFIER = /"(?:[^"]|"")*"|\(\d+(?:,\s*-?\d+)?\)/g;

/**
 * {@link canonicalTypeName} of a routine's argument or result.
 *
 * PostgreSQL stores no modifier there: `varchar(20)` is `character varying` in `pg_proc`, and two
 * arguments that differ only in a modifier are one function.
 *
 * @param typeName - Type name from a routine
 * @returns The Postgres long spelling, with no modifier
 */
export function routineTypeName(typeName: string): string {
  return canonicalTypeName(
    typeName.replace(MODIFIER, (part) => (part.startsWith('"') ? part : "")),
  );
}

function arraySuffix(typeName: string): string {
  let end = typeName.length;
  let suffix = "";
  while (end >= 2 && typeName.endsWith("[]", end)) {
    suffix = `[]${suffix}`;
    end -= 2;
  }
  return suffix;
}

function canonicalScalar(typeName: string): string {
  const varying = /^(?:varchar|character varying)(\(\d+\))$/.exec(typeName);
  if (varying !== null) return `character varying${varying[1] ?? ""}`;
  const fixed = /^(?:char|character)(\(\d+\))$/.exec(typeName);
  if (fixed !== null) return `character${fixed[1] ?? ""}`;
  const timed =
    /^(timestamp with time zone|timestamp without time zone|time with time zone|time without time zone|timestamptz|timestamp|timetz|time)(\(\d+\))?$/.exec(
      typeName,
    );
  if (timed !== null) return canonicalTime(timed[1] ?? "", timed[2] ?? "");
  const numeric = /^(?:decimal|numeric)(\(\d+(?:,\d+)?\))?$/.exec(typeName);
  if (numeric !== null) return `numeric${numeric[1] ?? ""}`;
  switch (typeName) {
    case "varchar":
      return "character varying";
    case "char":
      return "character";
    case "int":
    case "int4":
    case "integer":
      return "integer";
    case "int8":
    case "bigint":
      return "bigint";
    case "int2":
    case "smallint":
      return "smallint";
    case "bool":
    case "boolean":
      return "boolean";
    case "float8":
    case "double precision":
      return "double precision";
    case "float4":
    case "real":
      return "real";
    default:
      return typeName;
  }
}

function canonicalTime(name: string, precision: string): string {
  if (name === "timestamptz" || name === "timestamp with time zone") {
    return `timestamp${precision} with time zone`;
  }
  if (name === "timestamp" || name === "timestamp without time zone") {
    return `timestamp${precision} without time zone`;
  }
  if (name === "timetz" || name === "time with time zone") {
    return `time${precision} with time zone`;
  }
  return `time${precision} without time zone`;
}
