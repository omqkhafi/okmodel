/**
 * The prepared template for `testing()` on PGlite
 * (decision:testing-reuses-a-prepared-template-and-isolates-each-call).
 *
 * The first pool to claim a key applies the catalog and publishes a dump of its data
 * directory. Every later pool with that key starts from the dump instead of `initdb`.
 * The dump lives in this module until the process exits. `open` loads this module with a
 * dynamic import, so the connect entry does not carry it.
 */

/** What a pool hands `testing()` after it claims a template key. */
export type TemplateTicket = {
  /** The retained dump when the template exists. The pool then starts from it, without the catalog. */
  readonly dump: Blob | undefined;
  /** Takes the dump of this pool's database. Every waiting claim then starts from it. */
  publish(): Promise<void>;
  /** Gives the key up when the builder fails or closes before it published. A waiting claim builds. */
  abandon(): void;
};

/** The store's side of a ticket. `publish` takes the database to dump. */
export type TemplateClaim = Omit<TemplateTicket, "publish"> & {
  publish(db: {
    exec(sql: string): Promise<unknown>;
    dumpDataDir(compression: "none"): Promise<Blob>;
  }): Promise<void>;
};

type Slot = { readonly dump: Promise<Blob | undefined> };

let slots: Map<string, Slot> | undefined;

/**
 * Claims `key`. Concurrent claims wait for the one that is building.
 *
 * @param key - Catalog hash and extension set
 * @returns A claim with the dump when the template exists, else the builder's claim
 */
export async function claimTemplate(key: string): Promise<TemplateClaim> {
  const held = (slots ??= new Map());
  for (let slot = held.get(key); slot !== undefined; slot = held.get(key)) {
    const dump = await slot.dump;
    if (dump !== undefined) return { dump, publish: () => Promise.resolve(), abandon: () => {} };
  }
  let settle!: (dump: Blob | undefined) => void;
  const mine: Slot = { dump: new Promise((resolve) => (settle = resolve)) };
  held.set(key, mine);
  let finished = false;
  const finish = (dump: Blob | undefined): void => {
    if (finished) return;
    finished = true;
    if (dump === undefined) held.delete(key);
    settle(dump);
  };
  return {
    dump: undefined,
    async publish(db) {
      try {
        await db.exec("checkpoint");
        finish(await db.dumpDataDir("none"));
      } catch {
        finish(undefined);
      }
    },
    abandon: () => finish(undefined),
  };
}
