# network-types-read-mixed-ipv6-and-never-print-stored-text — Network types read mixed IPv6 and never print stored text

- **Status:** accepted
- **Area:** dialects
- **Supersedes:** none

---

`t.inet()` and `t.cidr()` read and write an IPv6 address that ends in a dotted IPv4 address: `::ffff:10.1.2.3`, `::1.2.3.4`, `64:ff9b::192.0.2.1`. Node's `socket.remoteAddress` returns the first form on a dual-stack server, and PostgreSQL prints it for every mapped address. Before, the codec refused the dotted form on write and accepted the hex form `::ffff:a01:203`, which PostgreSQL stores and prints back as `::ffff:10.1.2.3`, so the insert threw on its own read-back and the row stayed in the table. Every later read of that row failed.

The rule is one reading, `readNetwork` in `src/dialects/pg/network.ts`, for both directions. A host with a dot must end in four decimal octets with no leading zero, after a colon, and nothing else in it may be a dot. The tail stands for the last two groups, and the whole must be eight hex groups, or fewer with one `::`. The text is at most 45 characters, 39 for hex groups only. A bad octet, a tail that is not at the end, and too many groups are OKM1210. A read returns the text PostgreSQL prints, so `64:ff9b::192.0.2.1` comes back as `64:ff9b::c000:201`. A hex-only host keeps the check it had: the characters and the 39-character limit, and PostgreSQL judges the rest.

Decode of inet, cidr, macaddr, macaddr8, and a quoted range bound without its closing quote now refuses with `unreadable(type, rule)` and never repeats the stored text, as `decision:a-decode-refusal-never-repeats-the-text-it-read` does for the codecs it lists. `labelDecode` gives a table column its `table.field`. The encode messages are unchanged: they name the value the caller passed.

No public export, option, key, or error code changes.
