# a-deleted-or-out-of-order-migration-is-refused-before-apply — A deleted or out-of-order migration is refused before apply

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

`okm_history` stores a class and a catalog hash, not the statement, so apply cannot see an edited file. Adding that column would be a migration of the internal tables, and it is not in this change. Apply and status do refuse two facts that need no new data. A numbered history id whose file is missing, and that sorts before the last file still in the checkout, is OKM1954. A pending file that sorts before the last applied file, and does not share that file's number, is OKM1955. Apply throws. Status prints the same fact as diverged. An id that sorts after every file in this checkout is the database being ahead of the checkout (D197): a release that does not contain the newest migration, including a deleted file that was the newest. That stays ahead by expand or ahead by contract. Two files with one number stay OKM1548. A `provisioned@` or `baselined@` mark still covers every file up through that id. `restamp-N` and `push-N` are not files. `okm migrate verify` is unchanged: OKM1547 is still the scratch replay against the stored catalog, and OKM1548 is still the previous catalog, a sibling number, and a provision sibling.
