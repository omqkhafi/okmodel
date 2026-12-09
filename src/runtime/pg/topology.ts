/**
 * `topology()`: a primary and its replicas, declared by importing it.
 *
 * `connect(topology({ primary, replicas, routing }), { schema })` opens one pool
 * per endpoint and routes reads to a healthy replica. `routing` takes `probe`,
 * `select`, `consistency`, `fallback`, and `maxLag`. The value carries the
 * router, so `connect` calls it and never imports this module: an app that
 * connects to one URL loads none of it.
 */

import type { TopologyFeature } from "../../contracts/feature.js";
import connectTopology, { type TopologySetup } from "../topology.js";

export { Consistency, Fallback, Select } from "../topology.js";
export type { ConsistencyMode, FallbackMode, SelectMode } from "../topology.js";

export type {
  ReplicaCandidate,
  ReplicaInput,
  ReplicaState,
  RouteEvent,
  RouteName,
  RoutedClient,
  TopologyInput,
  TopologyOptions,
  TopologyRouting,
  TopologySetup,
} from "../topology.js";

/**
 * Declares a primary and its replicas.
 *
 * @param setup - The primary URL, the replicas, and `routing`
 * @returns The value `connect` accepts in place of a URL
 */
export function topology(setup: TopologySetup): TopologyFeature {
  const { routing, ...target } = setup;
  return {
    "~feature": "topology",
    connect: (options, open) =>
      connectTopology(target, { ...options, routing } as never, open as never),
  };
}
