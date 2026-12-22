# every-reader-takes-the-namespaces-a-catalog-declares — Every reader takes the namespaces a catalog declares

- **Status:** accepted
- **Area:** tooling, dialects, runtime
- **Supersedes:** none

---

`catalogNamespaces(catalog, base)` is the one list of the namespaces a catalog declares: the catalog namespace, then every namespace of a managed table, view, materialized view, or function. Readers take the list from it and do not build their own. Startup without a `.okm` artifact places the `schema()` catalog the way `okm build` does before it hashes, and loads placement only when a table sets `namespace`, so a schema without the option hashes as before. The signing-key table is looked up in the catalog namespace, and a column-level SELECT, INSERT, or UPDATE on it is OKM1710. `okm pull` without `--namespace` reads the namespaces the schema file declares. With no schema file it reads the catalog namespace and each namespace that holds a table owned by the owner of `okm_meta`, leaving out one with its own `okm_meta`, which belongs to another catalog, and one that repeats a table name, which one catalog cannot hold. `retired:` rows are read from the `okm_meta` of every listed namespace and written to the one in the catalog namespace.
