# the-stable-surface-lists-public-names — The stable surface lists public names

- **Status:** accepted
- **Area:** product
- **Supersedes:** none

---

`okmodel/expr`, `okmodel/event`, and `okmodel/fn` export the names an application calls. Plumbing that only tooling uses (`nodeOf`, `isExpr`, `EXPR_AS`, `Node`, `COMMAND_TAGS`, `resolveRoleTokens`, `registeredRoutines`) is `okmodel/internal`. A name with no caller (`PreparedMode`, `hasCapability`, `readCapability`) is deleted. `DriverError` is exported once, from `okmodel/pg/postgresjs`. A reserved member that is never accepted (`TableOptions.computed`, `TraitDefinition.methods` and `requires`, `codecs.timestamps`, `RowCountMode` `"matched"`) leaves the public type. `applyFleet` is a public async generator and is on the surface.

Where `D340` names `isExpr` and `nodeOf` as public exports, this record decides. `D340` is not edited.
