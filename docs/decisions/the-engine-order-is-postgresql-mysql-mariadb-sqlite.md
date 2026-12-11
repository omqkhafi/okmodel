# the-engine-order-is-postgresql-mysql-mariadb-sqlite — The engine order is PostgreSQL, MySQL, MariaDB, SQLite

- **Status:** accepted
- **Area:** product
- **Supersedes:** D4, D265

---

OKModel's mission is to turn SQL into TypeScript with real tools for the whole data layer. It starts with PostgreSQL, and the engines after it come in this order: MySQL, then MariaDB, then SQLite, then more. D4 and D265 put SQLite before MySQL, and D4 said others would come as community dialect packages. The owner changed the order, so both sentences are superseded. D265 also holds the offline-first constraints R1 to R7 and the 0.8 line-up. Those are unchanged, and only its sequence sentence is replaced. The record stays in `D265.md`.

Only PostgreSQL ships. The README and the Why OKModel page say so in the same words: PostgreSQL is supported today and uses its features directly, and MySQL, MariaDB, and SQLite are planned in that order. A planned engine has no date, no version, and no claim of partial support, and no page may describe one as working in part.

A dialect is not accepted from outside before the core is split into an engine-neutral part and a PostgreSQL part. Until then the contribution protocol stays internal, as the design says, and there is no community dialect package. D5 names import paths and not an order, so it stands. `docs/roadmap.md` lists the order under Next.

The README and the Why OKModel page are where the order shows. A sentence that is true of one engine, such as a feature only PostgreSQL has, stays as it is and is not turned into a promise for another.
