# a-signed-context-is-verified-once-and-runs-parallel — A signed context is verified once and runs parallel

- **Status:** accepted
- **Area:** runtime, dialects, tooling
- **Supersedes:** none

---

`okm_ctx_unscoped()` verified the HMAC on every scoped statement to answer a question that is almost always no. It now looks for the text `"unscoped":true` in `okm.ctx` first, and answers `false` without the signature when it is not there. An unverified `false` is safe: any login already gets it by setting `okm.ctx` to `''`, and it adds no row. A `true` is always verified. The signer writes the flag in exactly that form, and the JSON escapes a quote inside a value, so a value never reads as the flag. A test holds the two sides together.

The verifier and the getters are `PARALLEL SAFE`, so a query under a signed policy can use parallel workers. They read the settings, which workers inherit, and `now()`, and write nothing. `fn({ parallel: "safe" | "restricted" })` is part of a function in the catalog. No value means the server's default, so the hash of every other function stays. A live marking that neither the schema nor the previous snapshot states is information (OKM2107), as a comment is. A procedure has none.

The getters stay PL/pgSQL. SQL-language getters were measured: they cost about 30 microseconds more for each statement that is planned each time.

No body uses `nullif` or `is distinct from`: both find `=` through the caller's `search_path`, so a login with `set search_path to evil, pg_catalog, public` could blank a claim of a valid context. Every operator is written `OPERATOR(pg_catalog.…)`. The verifier reads the key id and the signature at fixed offsets (16 and 64 characters), so a malformed text is `reason=signature`, and `reason=key` means a well-formed text whose key id the table does not hold. The functions a signed session generates are exempt from OKM2127: they raise 42501 on purpose.

An existing database takes one `expand` migration that only replaces functions. The wire format does not change. Issue: none (PR only)
