# a-page-since-follows-the-last-released-tag — A page since follows the last released tag

- **Status:** accepted
- **Area:** docs
- **Supersedes:** none

---

`scripts/docs-since.ts` anchors on the last released tag, not on `v0.10.6`. A handbook page whose file does not exist at that tag is the next minor. A page that existed keeps its `since`, and the next minor on such a page is put back to the released minor. The tag and the two minors are three constants in that script and move together when a minor is released. Today they are `v0.11.2`, `"0.12"`, and `"0.11"`.

D372 and D375 fixed the anchor at `v0.10.6` before 0.11 shipped. After that release the fixed anchor asked for `"0.11"` on a page that is new in 0.12.
