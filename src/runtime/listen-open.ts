/**
 * Opens a listen socket from a loader stored by `armListen`.
 *
 * Loaded on the first listen, not when the client module is imported.
 * A failed load rejects that call and leaves the loader in place for the next one.
 */

import type { ListenNotify, ListenSocket, ListenTls } from "./client.js";

type OpenListen = (
  url: string,
  onNotify: ListenNotify,
  onLost: (error: unknown) => void,
  tls?: ListenTls,
) => Promise<ListenSocket>;

/**
 * Opens the listen connection for `kind`.
 *
 * @param drivers - Openers already registered
 * @param slot - A loader, or the load that is in flight
 * @param kind - Driver mark
 * @param url - Direct Postgres URL
 * @param onNotify - Called for each notification
 * @param onLost - Called when the socket errors or closes
 * @param tls - Native TLS for the listen socket
 * @returns The socket
 */
export async function openArmedListen(
  drivers: Map<number, OpenListen>,
  slot: Map<number, Promise<void> | (() => Promise<OpenListen>)>,
  kind: number,
  url: string,
  onNotify: ListenNotify,
  onLost: (error: unknown) => void,
  tls?: ListenTls,
): Promise<ListenSocket> {
  let open = drivers.get(kind);
  if (open === undefined) {
    const held = slot.get(kind);
    if (typeof held === "function") {
      const work = held().then((opened) => {
        drivers.set(kind, opened);
      });
      slot.set(kind, work);
      void work.catch(() => {
        if (slot.get(kind) === work) slot.set(kind, held);
      });
      await work;
      open = drivers.get(kind);
    } else if (held !== undefined) {
      await held;
      open = drivers.get(kind);
    }
  }
  if (open === undefined) throw new Error("this driver does not keep a listen connection");
  return open(url, onNotify, onLost, tls);
}
