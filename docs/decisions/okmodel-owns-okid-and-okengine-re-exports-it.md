# okmodel-owns-okid-and-okengine-re-exports-it — okmodel owns okid and okengine re-exports it

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`src/runtime/ids/okid.ts`, `okid-shared.ts`, and `okid-extended.ts` were a vendored copy of okengine, with `okid.vendor.json` and `scripts/okid-drift.ts` failing when either side moved. okengine depends on okmodel, so the lower layer owns the code. okmodel is now the source of truth, and okengine will re-export `okid` from `okmodel/ids`. The vendor record, the drift script, the `okid-drift` package script, and its steps in `pr-check`, `ci-fail`, and the CI workflow are gone. The exports of `okmodel/ids` are unchanged.

The minter takes okengine's pool (okengine #123): random bytes come from a 16 KiB pool that one `crypto.getRandomValues` call refills, each byte is served once, and an id is built in a scratch buffer and decoded once. Entropy per id is unchanged. The pool lives in process memory, so an id stays an identifier and never a secret (this also settles decision D153's "source of truth" clause: okmodel is it now). The options path stays a static import, so the minter stays synchronous and okmodel adds no `lazyRequire`.
