# pglite-loads-pgvector-on-demand — PGlite loads pgvector on demand

- **Status:** accepted
- **Area:** adapters
- **Supersedes:** none

---

PGlite 0.6.1 ships 34 contrib bundles and none is `vector`. pgvector is the separate package `@electric-sql/pglite-pgvector`, whose peer is `@electric-sql/pglite` at the same version. When the schema declares the `vector` extension, PGlite startup in `pglite-boot.ts` imports that package and passes its `vector` bundle to PGlite before wasm init, with the contrib bundles. There is no new public option. The import is a dynamic import with a variable specifier, reached only on that path, so a schema without `vector` never reads the package, the bundler leaves it external, and the connect graph does not grow. The package is an optional peer of `okmodel` (`^0.1.1`). When it is missing, OKM1946 names the package and `bun add @electric-sql/pglite-pgvector`. A PGlite `extension "vector" is not available` text does not reach the caller for that case. The hook is `prepareExtensions`, which only `testing()` calls today. `open()` used alone, `okm dev`, `okm check` scratch databases, and the docs Run feature open PGlite with no bundle and are unchanged.
