/**
 * The listing of a flow's definitions as plain data, which the tools build their reports and diagrams from.
 *
 * The words it takes from other modules:
 * - a row (rows.ts): what defineFlow gives a variant for one signal, fact or outcome.
 * - a moment (outcomes.ts, Moment): when a declared handler runs, its `on`.
 */
import type { HandlerRef, HandlerSpecs, TimedOutSpec } from "./outcomes";
import type { AnyDefinition } from "./state";
import {
  EVENTS,
  FACTS,
  HANDLERS,
  HOLDS,
  IS_ASYNC,
  IS_INITIAL,
  IS_TRANSITIONAL,
  OUTCOME_ROWS,
  SIGNAL_REDUCERS,
  SIGNALS,
} from "./symbols";
import { declaredTree } from "./tree";

/**
 * The definitions `states`, and those their `.holds()` declare at any depth, each once in pre-order, as plain data.
 * - Per definition: its name, signals, facts, `holds` (prop to the held state's name), events and variants.
 * - Per variant: its name; its `initial`, `transitional` and `async` marks; the names its rows take, by defineFlow's
 *   groups (`signals`, `facts`, `outcomeRows`, which leaves FAILURE out); its declared handlers.
 * - Per handler: its name, its id, its moment, and its outcomes' names and kinds (a timedOut's with `timeoutMs`).
 *
 * Everything comes in the order it was declared. Variants come as JavaScript orders an object's keys, integer names
 * first. Transitions are not listed: they exist only as what a row returns.
 */
export function listStates(states: readonly AnyDefinition[]) {
  return [...declaredTree(states)].map((def) => {
    const facts = Object.keys(def[FACTS] as object);
    return {
      name: String(def),
      signals: Object.keys(def[SIGNALS] as object),
      facts,
      holds: Object.fromEntries(Object.entries(def[HOLDS]).map(([prop, held]) => [prop, String(held())])),
      events: Object.keys(def[EVENTS]),
      variants: Object.entries(def).map(([name, variant]) => {
        // Both groups' rows are kept in one record by message name, since the engine reduces a fact as a signal.
        const rows = Object.keys(variant[SIGNAL_REDUCERS]);
        const refs = variant.handlers as Readonly<Record<string, HandlerRef>>;
        return {
          name,
          initial: variant[IS_INITIAL],
          transitional: variant[IS_TRANSITIONAL],
          async: variant[IS_ASYNC],
          signals: rows.filter((row) => !facts.includes(row)),
          facts: rows.filter((row) => facts.includes(row)),
          outcomeRows: Object.keys(variant[OUTCOME_ROWS]),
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
    };
  });
}
