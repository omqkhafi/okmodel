# a-decode-refusal-never-repeats-the-text-it-read — A decode refusal never repeats the text it read

- **Status:** accepted
- **Area:** dialects
- **Supersedes:** none

---

A codec that cannot read text from the server refuses with OKM1210 and does not put that text in the message. The text is stored data, and an error message reaches logs. With `bytea_output = escape` on the server, every read of a bytea column failed and the message carried the stored bytes. The refusal is now `unreadable(type, rule, fix)` in `src/dialects/pg/misuse.ts`: it names the type and what the codec reads (`bytea read from the server must be \x followed by an even number of hex digits, and the server setting bytea_output must be hex. The value is not shown.`), and the fix names the setting to check. `schema()` wraps the decoder of each table column with `labelDecode`, which adds `Column table.field: ` and sets `table` and `columns` on the error, so the log says which column. Only an `unreadable` refusal is renamed. Any other OKM1210 keeps its own message.

Decode paths that now use it: boolean, bytea, real and double, enum labels, point, line, `bigint` as a number and as a bigint, smallint and integer, range, multirange, range arrays, timestamptz, timestamp, date, time, timetz, and interval. The text `when as is number` stays in the number-mode `bigint` message, which `raw()` and the tests read.

**Left as they were.** An encode refusal still names the value the caller passed: it is the caller's own input, and `encode-column.ts` hides it for a sensitive column. `decodeCount` and the view count decoder still print the count, which is a computed number and not a stored value. A decoder reached through `t.<type>().decode(...)` on a builder, or through `raw()`, has no table column and so no label.
