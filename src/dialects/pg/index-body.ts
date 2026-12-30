/**
 * What an index has besides its name and table, as one text. Two levels of one partitioned index
 * print the same.
 *
 * @param oid - SQL expression for the index oid
 */
export function indexBodySql(oid: string): string {
  const text = `pg_get_indexdef(${oid})`;
  return `substr(${text}, position(' USING ' in ${text}))`;
}
