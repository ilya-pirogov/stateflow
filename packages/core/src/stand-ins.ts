/**
 * Which declared handlers of a flow have an implementation set, and the stand-ins that replace them: listHandlers lists
 * what runs for each, checkHandlersSet throws (SF103) at a send while one has nothing set, and replaceHandlers puts a
 * stand-in in place of every one. dispatchNow (flow.ts) checks at a send.
 *
 * Its words, defined at the top of index.ts: a declared handler and its moment, a stand-in.
 */
import type { StandIn } from "./handlers";
import { prepareSnapshot, type StateFlowMeta, stateMeta } from "./meta";
import type { HandlerRef } from "./outcomes";
import { flowsDeclaringHandlers, type StateVariant } from "./state";
import { DEF, HANDLERS, VARIANT } from "./symbols";
import { declaredTree } from "./tree";
import { StateFlowError } from "./utils";

/**
 * The handlers `target`'s flow declares, as plain data JSON.stringify writes as it is: each with its variant as
 * "<state>.<variant>", its kind (the moment it runs at, a Moment), its declared name, and `set`, what runs for it:
 * "stand-in" while replaceHandlers is in force, else "implementation" when addHandler registered one; null when none
 * is, which a send refuses (see dispatchNow in flow.ts).
 *
 * They are the handlers of the definitions of the target's states and of those their `.holds()` declare, at any depth,
 * in pre-order, each definition's variants in its keys' order and each variant's handlers in their declaration's order.
 *
 * @throws StateFlowError when `target` was never applied, or its flow was disposed
 */
export function listHandlers(target: object) {
  const meta = stateMeta(target);
  // Read from the instances: one FlowConfig.start gave may be of another definition than its state's.
  const roots = Object.values(prepareSnapshot(target, meta)).map((x) => x[VARIANT][DEF]);
  return [...declaredTree(roots)].flatMap((def) =>
    // A definition's own enumerable values are its variants.
    Object.values(def).flatMap((variant: StateVariant) =>
      Object.entries(variant[HANDLERS]).map(([name, { ref, spec }]) => ({
        variant: String(variant),
        kind: spec.on,
        name,
        set: whatRunsFor(meta, ref),
      })),
    ),
  );
}

/** What runs for the declared handler `ref`, as listHandlers names it. */
function whatRunsFor(meta: StateFlowMeta, ref: HandlerRef): "stand-in" | "implementation" | null {
  if (meta.handlersReplacedBy !== null) {
    return "stand-in";
  }
  return meta.implementations.has(ref) ? "implementation" : null;
}

/**
 * Throws when a handler the flow of `target` declares has nothing set for it (see listHandlers), naming each; otherwise
 * marks every handler verified set, so later sends skip the check until a stand-in's dispose clears the mark (see
 * replaceHandlers) or a defineFlow declares handlers (see flowsDeclaringHandlers in state.ts). The check waits for a send, not
 * applyFlow, so a test can build a product as production builds it and replace its handlers before anything runs.
 */
export function checkHandlersSet(target: object, meta: StateFlowMeta): void {
  const missing = listHandlers(target).filter(({ set }) => set === null);
  if (missing.length > 0) {
    const names = missing.map(({ variant, name }) => `${variant}.${name}`).join(", ");
    throw new StateFlowError(
      "SF103",
      `${meta.name}: no implementation is set for ${names}; register each with addHandler, or replace the handlers with replaceHandlers`,
    );
  }
  meta.handlersVerifiedAt = flowsDeclaringHandlers;
}

/**
 * Replaces every declared handler of `target`'s flow, registered or not, with what `standIn` gives for it, until the
 * returned Disposable is disposed: each time the engine would call a handler's implementation, it calls
 * `standIn(handler, { on, path })`, with the moment the handler is declared at and the path of the node it runs on, and
 * calls the function that returns as it would call the implementation. A stand-in that answers noOutcome (outcomes.ts)
 * lets the handler do nothing. It is how a test tool runs a product's logic with no real handler, or with every real
 * one replaced, on one target: other targets keep theirs.
 *
 * While it is in force every declared handler counts as set. Its dispose puts the implementations back and makes the
 * target's next send check again that every declared handler has one (see dispatchNow in flow.ts). What is already
 * under way, a transition's end or a background handler's answer, runs with what is set then. A later call replaces
 * the stand-in of an earlier one, whose dispose then changes nothing.
 *
 * @throws StateFlowError when `target` was never applied, or its flow was disposed
 */
export function replaceHandlers(target: object, standIn: StandIn): Disposable {
  const meta = stateMeta(target);
  meta.handlersReplacedBy = standIn;
  return {
    [Symbol.dispose]: () => {
      if (meta.handlersReplacedBy === standIn) {
        meta.handlersReplacedBy = null;
        meta.handlersVerifiedAt = -1;
      }
    },
  };
}
