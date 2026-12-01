/**
 * The listing of a flow's definitions as plain data, which the tools build their reports and diagrams from.
 *
 * Its words, defined at the top of index.ts: a row, a moment.
 */
import type { HandlerRef, HandlerSpecs, TimedOutSpec } from "./outcomes";
import type { AnyDefinition } from "./state";
import {
  ANSWER_ROWS,
  EVENTS,
  FACT_REDUCERS,
  FACTS,
  FOLD_ROWS,
  HANDLERS,
  HOLDS,
  IS_ASYNC,
  IS_INITIAL,
  IS_TRANSITIONAL,
  SIGNAL_REDUCERS,
  SIGNALS,
} from "./symbols";
import { declaredTree } from "./tree";

/**
 * The definitions `states`, and those their `.holds()` declare at any depth, each once in pre-order, as plain data.
 * - Per definition: its name, signals, facts, `holds` (prop to the names of the states it may hold, a list always),
 *   events and variants.
 * - Per variant: its name; its `initial`, `transitional` and `async` marks; the names its rows take, by defineFlow's
 *   groups (`signals`, `facts`, `outcomeRows`, which leaves FAILURE out); its declared handlers. `outcomeRows` lists
 *   the outcomes of its own enter, update and transition handlers first, then the others.
 * - Per handler: its name, its id, its moment, and its outcomes' names and kinds (a timedOut's with `timeoutMs`).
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
    variants: Object.entries(def).map(([name, variant]) => {
      const refs = variant.handlers as Readonly<Record<string, HandlerRef>>;
      return {
        name,
        initial: variant[IS_INITIAL],
        transitional: variant[IS_TRANSITIONAL],
        async: variant[IS_ASYNC],
        signals: Object.keys(variant[SIGNAL_REDUCERS]),
        facts: Object.keys(variant[FACT_REDUCERS]),
        outcomeRows: [...Object.keys(variant[FOLD_ROWS]), ...Object.keys(variant[ANSWER_ROWS])],
        handlers: Object.entries(variant[HANDLERS] as HandlerSpecs).map(([handler, { on, outcomes }]) => ({
          name: handler,
          id: refs[handler].id,
          on,
          outcomes: Object.entries(outcomes).map(([outcome, spec]) => ({
            name: outcome,
            kind: spec.kind,
            // Only a timedOut's spec has the key, which its type here does not say, hence the cast. An entry of
            // another outcome has no key, rather than one set to undefined.
            ...("timeoutMs" in spec && { timeoutMs: (spec as TimedOutSpec).timeoutMs }),
          })),
        })),
      };
    }),
  }));
}
