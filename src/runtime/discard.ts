/**
 * The discard hook a reserved connection carries.
 *
 * `tx()` reads it when a stop lands with a statement still in flight, and
 * closes the connection instead of sending `ROLLBACK`. A wrapper built as a
 * fresh object drops the symbol, so the hook has to be copied on purpose.
 */

/**
 * Copies a connection's discard hook onto a wrapper.
 *
 * The wrapper's hook calls the inner one, with the inner connection as
 * `this`. A connection with no hook is returned unchanged.
 *
 * @param wrapper - The connection the runtime holds
 * @param inner - The connection underneath
 * @returns `wrapper`
 */
export function forwardDiscard<T extends object>(wrapper: T, inner: object): T {
  const key = Symbol.for("okmodel.connection.discard");
  const close: unknown = Reflect.get(inner, key);
  if (typeof close !== "function") return wrapper;
  Object.defineProperty(wrapper, key, {
    configurable: true,
    value: () => {
      (close as () => void).call(inner);
    },
  });
  return wrapper;
}
