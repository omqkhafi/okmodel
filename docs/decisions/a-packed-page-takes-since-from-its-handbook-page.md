# a-packed-page-takes-since-from-its-handbook-page — A packed page takes since from its handbook page

- **Status:** accepted
- **Area:** docs
- **Supersedes:** none

---

`scripts/docs-pack.ts` reads `since` from the front matter of the handbook page a packed page is made from. A handbook page with no `since` fails the script. `DOC_META` holds `since` only for the pages with no handbook page: `index.md`, `capabilities.md`, and `extension-compatibility.md`.

The script used to keep a second list. A page missing from it got `"0.10"`, so `docs/partitions.md` and `docs/policies.md` named a version that did not have the feature. Where the two lists disagreed, the handbook page now names the first release tag that shipped its feature, which can be older than `"0.10"`.
