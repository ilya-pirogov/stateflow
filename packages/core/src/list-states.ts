/**
 * The listing of a flow's definitions as plain data, which the tools build their reports and diagrams from.
 *
 * Its words, defined at the top of index.ts: a row, a moment.
 */
import { rowOf, type TimedOutSpec } from "./outcomes";
import type { AnyDefinition, StateVariant } from "./state";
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
  TAKES,
} from "./symbols";
import { declaredTree } from "./tree";

/**
 * The definitions `states`, and those their `.holds()` declare at any depth, each once in pre-order, as plain data.
 * - Per definition: its name, signals, facts, `holds` (prop to the names of the states it may hold, a list always),
 *   events and variants.
 * - Per variant: its name; its `initial`, `transitional` and `async` marks; the names its rows take, by defineFlow's
 *   groups (`signals`, `facts`, `outcomeRows`, which leaves FAILURE out); its declared handlers; and, when its
 *   defineFlow takes other states' outcomes, `takes`: one per ref an entry of `takes` lists, the handler's id with the
 *   outcomes taken. `outcomeRows` lists the rows under `outcomes`: of the outcomes of its own enter, update and
 *   transition handlers first, then the others.
 * - Per handler: its name, its id, its moment, and its outcomes' names and kinds (a timedOut's with `timeoutMs`). The
 *   outcomes of a handler defineFlow declares say whether they carry a row (`row`).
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
      outcomeRows: [...Object.keys(variant[FOLD_ROWS]), ...Object.keys(variant[ANSWER_ROWS])],
      handlers: Object.entries(variant[HANDLERS]).map(([handler, { ref, spec }]) => {
        // The rows of the outcomes of a handler the variant's options declare are listed under outcomeRows.
        const declaredInFlow = !Object.hasOwn(variant.handlers, handler);
        return {
          name: handler,
          id: ref.id,
          on: spec.on,
          outcomes: Object.entries(spec.outcomes).map(([outcome, declared]) => ({
            name: outcome,
            kind: declared.kind,
            // Only a timedOut's spec has the key, which its type here does not say, hence the cast. An entry of
            // another outcome has no key, rather than one set to undefined.
            ...("timeoutMs" in declared && { timeoutMs: (declared as TimedOutSpec).timeoutMs }),
            ...(declaredInFlow && { row: rowOf(declared) !== undefined }),
          })),
        };
      }),
      // Listed only for a variant that takes something under `takes`, as `row` only for a handler defineFlow declares:
      // a variant whose options declare its handlers lists the rows that take other states' outcomes in outcomeRows.
      ...(variant[TAKES].length > 0 && {
        takes: variant[TAKES].flatMap(({ from, rows }) =>
          from().map((ref) => ({ handler: ref.id, outcomes: Object.keys(rows) })),
        ),
      }),
    })),
  }));
}
