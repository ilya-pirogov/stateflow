import packageJson from "./package-json";

export { Box, BoxOptions, DisposableBox, isBox } from "./box";
export { definitionOf, FrozenMap, FrozenSet, Items } from "./collections";
export { listen } from "./events";

export { applyFlow, dispatch, disposeFlow, lock, settled, subscribeFlow, sync } from "./flow";
export { Implementation, StateManager } from "./handlers";
export { listStates } from "./list-states";
export { ResultCollector } from "./log-entry";
export {
  addGlobalLogHandler,
  consoleLogHandler,
  StateFlowLogEntry,
  StateFlowLogHandler,
  setConsoleLogSilenced,
  setGlobalDispatchContextProvider,
} from "./logger";
export { DispatchFn, DispatchOptions, FlowChange, FlowConfig, FlowSubscriber } from "./meta";
export {
  Answers,
  HandlerRef,
  ignored,
  Moment,
  noOutcome,
  OutcomeRecord,
  ok,
  passedByCaller,
  rejected,
  timedOut,
} from "./outcomes";
export {
  HandlerResult,
  Result,
  ResultKind,
  StateResult,
  TransitionOptions,
} from "./result";
export { defineFact, defineSignal, Message, MessageKind, ReducerContext, Signal } from "./signal";
export { listHandlers, replaceHandlers } from "./stand-ins";
export {
  defineFlow,
  defineState,
  EventRef,
  FailureData,
  FlowSnapshot,
  InstanceOf,
  isIn,
  isState,
  isVariant,
  ReducerReturn,
  StateDefinition,
  StateInstance,
  StateVariant,
  stateVar,
} from "./state";
// FAILURE keys a failure's row; the others key members of exported types. Exported so that a consumer's declarations
// can name them.
export { FAILURE, PARSER, SIGNALS, STRING_REPR, VARIANT } from "./symbols";
export { addFlowTap, FlowTap, FlowTapStep } from "./taps";
export { declaredTree } from "./tree";
export { Infer, StateFlowError, serializeDebug, TransitionAborted } from "./utils";

declare global {
  // eslint-disable-next-line no-var
  var __STATE_FLOW__: { version: string };
}

// Exposes the running version on the global object so it can be inspected from the
// browser/node console without importing the package — e.g. `globalThis.__STATE_FLOW__.version`.
globalThis.__STATE_FLOW__ ??= {
  version: `${packageJson.version} (${packageJson.branch} <${packageJson.commit}>)`,
};
