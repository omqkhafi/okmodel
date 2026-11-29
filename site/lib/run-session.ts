/**
 * One Run button's listener.
 *
 * A second press replaces the listener and the generation. A result from the
 * first press no longer has anywhere to go.
 */

import type { RunEvent } from "./run-protocol.js";

/** Receives worker events for the current press. */
export type RunListener = (event: RunEvent) => void;

/** The button's current press. */
export type RunSession = {
  /** Generation of the latest {@link RunSession.start}. */
  readonly generation: number;
  /**
   * Starts a press.
   *
   * @param listener - Called for events of the returned generation
   * @returns The generation to send to the worker
   */
  start(listener: RunListener): number;
  /** Drops the listener. Later events are ignored. */
  leave(): void;
  /**
   * Delivers an event when it belongs to the current press.
   *
   * @param event - Worker message
   * @returns Whether the listener was called
   */
  deliver(event: RunEvent): boolean;
};

/**
 * A session that keeps only the latest listener.
 */
export function createRunSession(): RunSession {
  let generation = 0;
  let listener: RunListener | undefined;
  return {
    get generation() {
      return generation;
    },
    start(next) {
      generation += 1;
      listener = next;
      return generation;
    },
    leave() {
      generation += 1;
      listener = undefined;
    },
    deliver(event) {
      if (event.generation !== generation || listener === undefined) return false;
      listener(event);
      return true;
    },
  };
}
