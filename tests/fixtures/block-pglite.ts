/**
 * `bun --preload` module that makes `@electric-sql/pglite` unavailable.
 *
 * The package is optional. A project without it must still get an `okm check`
 * that finishes, so the tests run the CLI the way that project would see it.
 */

Bun.plugin({
  name: "block-pglite",
  setup(build) {
    build.module("@electric-sql/pglite", () => {
      throw new Error("Cannot find package '@electric-sql/pglite'");
    });
  },
});
