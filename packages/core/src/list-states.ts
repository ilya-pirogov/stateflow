/**
 * The listing of a flow's definitions as plain data, which the tools build their reports and diagrams from.
 *
 * Its words, defined at the top of index.ts: a row, a moment.
 */
import { rowOf, type TimedOutSpec } from "./outcomes";
import type { AnyDefinition, StateVariant } from "./state";
import {
  EVENTS,
  FACT_REDUCERS,
  FACTS,
  HANDLERS,
  HOLDS,
  IS_ASYNC,
  IS_INITIAL,
  IS_TRANSITIONAL,
  SIGNAL_REDUCERS,
  SIGNALS,
  TAKES,
} from "./symbols";
import { declaredTree } from "./tree";

/**
 * The definitions `states`, and those their `.holds()` declare at any depth, each once in pre-order, as plain data.
 * - Per definition: its name, signals, facts, `holds` (prop to the names of the states it may hold, a list always),
 *   events and variants.
 * - Per variant: its name; its `initial`, `transitional` and `async` marks; the names of the signals and facts it has
 *   rows for; its declared handlers; and `takes`: one per ref an entry of its `takes` lists, the handler's id with the
 *   outcomes taken.
 * - Per handler: its name, its id, its moment, and its outcomes' names, kinds and whether each carries a row (`row`); a
 *   timedOut's with `timeoutMs`, a threw's with `threw: true`.
 *
 * Everything comes in the order it was declared. Variants come as JavaScript orders an object's keys, integer names
 * first. Transitions are not listed: they exist only as what a row returns.
 */
export function listStates(states: readonly AnyDefinition[]) {
  return [...declaredTree(states)].map((def) => ({
    name: String(def),
    signals: Object.keys(def[SIGNALS] as object),
    facts: Object.keys(def[FACTS] as object),
    holds: Object.fromEntries(Object.entries(def[HOLDS]).map(([prop, held]) => [prop, held().map(String)])),
    events: Object.keys(def[EVENTS]),
    variants: Object.entries(def).map(([name, variant]: [string, StateVariant]) => ({
      name,
      initial: variant[IS_INITIAL],
      transitional: variant[IS_TRANSITIONAL],
      async: variant[IS_ASYNC],
      signals: Object.keys(variant[SIGNAL_REDUCERS]),
      facts: Object.keys(variant[FACT_REDUCERS]),
      handlers: Object.entries(variant[HANDLERS]).map(([handler, { ref, spec }]) => ({
        name: handler,
        id: ref.id,
        on: spec.on,
        outcomes: Object.entries(spec.outcomes).map(([outcome, declared]) => ({
          name: outcome,
          kind: declared.kind,
          // Only a timedOut's spec has `timeoutMs`, which its type here does not say, hence the cast, and only a threw's
          // has `threw`. An entry of another outcome has no such key, rather than one set to undefined.
          ...("timeoutMs" in declared && { timeoutMs: (declared as TimedOutSpec).timeoutMs }),
          ...("threw" in declared && { threw: true }),
          row: rowOf(declared) !== undefined,
        })),
      })),
      takes: variant[TAKES].flatMap(({ from, rows }) =>
        from().map((ref) => ({ handler: ref.id, outcomes: Object.keys(rows) })),
      ),
    })),
  }));
}
