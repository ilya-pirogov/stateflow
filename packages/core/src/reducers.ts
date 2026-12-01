/**
 * Where the rows run, each in reducer scope. A row is also called a reducer, and the names here use the word for rows
 * of every kind. The rows run here are:
 * - the signal reducers of every node in the flow's tree (top-level and nested states) whose variant has one. They run
 *   on the frozen snapshot from before the signal, and each return is read as a decision or as a result that decides
 *   nothing (see reduce).
 * - the rows that fold, into their own nodes, the outcomes with data a step's handlers answer, and FAILURE's data in
 *   the failed step (see fold).
 * - the rows by which other states take an outcome, read as answers on the snapshot the step started from (see
 *   reduceOutcomeInStep).
 * - the rows by which a node and other states take an outcome a background handler answered, read as answers on the
 *   committed snapshot (see reduceBackgroundAnswer).
 *
 * Its words, defined at the top of index.ts: a row, fold, a decision, an answer, a step, the failed step, a background
 * handler.
 */
import { isBox } from "./box";
import { FrozenMap, FrozenSet, type Items, keyString } from "./collections";
import { type Row, rowOf } from "./outcomes";
import { runInReducer } from "./reducer-scope";
import {
  type Decision,
  type DeclaredTransition,
  mergeResults,
  Result,
  ResultKind,
  StateResult,
  Verdict,
} from "./result";
import type { ReducerContext, Signal } from "./signal";
import {
  type AnyDefinition,
  declaredOutcomeNames,
  type FlowSnapshot,
  getName,
  isFlowDefined,
  isState,
  type StateDefinition,
  type StateInstance,
  takenRowsOf,
} from "./state";
import {
  ANSWER_ROWS,
  DEF,
  FACT_REDUCERS,
  type FAILURE,
  FOLD_ROWS,
  HANDLERS,
  SIGNAL_REDUCERS,
  SNAPSHOT,
  VARIANT,
} from "./symbols";
import {
  above,
  below,
  childPositions,
  type HandlerCall,
  instanceAt,
  type Path,
  type Position,
  pathName,
  positionKey,
  replaceAt,
  sameKey,
  sameNestedStates,
  samePath,
  topLevel,
  valueAt,
} from "./tree";
import { isPlainObject, isThenable, StateFlowError } from "./utils";

/** A row's decision placed in the decided tree: the decision, its node, and the instance the row ran on. */
export type Answer = Decision & {
  /** The node's place in the decided tree. */
  node: Decided;
  /** The node's instance in the snapshot the row ran on. */
  before: StateInstance;
};

/** A node whose row answered, or an ancestor of one. Subtrees where no row answered are left out. */
export type Decided = {
  path: Path;
  /** Its row's answer; null for an ancestor whose row did not answer. */
  answer: Answer | null;
  /** The decided nodes it holds, by their positions in it, in pre-order. */
  below: Array<{ position: Position; decided: Decided }>;
};

/** An answer that declared a transition. It always names its failed state: StateResult.transition requires one. */
export type DeclaredAnswer = Answer & { transition: DeclaredTransition; failed: StateInstance };

/** What the rows decided for one signal or outcome. The rows run in pre-order, the states in the flow's order. */
export type Reduction = {
  /** The decided tree of each top-level state that has one, by state name. */
  decided: Map<string, Decided>;
  /** Every answer, in the order the rows ran. */
  answers: Answer[];
  /** The answers that declared a transition, in the same order. */
  declared: DeclaredAnswer[];
};

/**
 * Runs the reducer that each node of the flow's tree has for `signal`.
 * - They run in pre-order, the states in the flow's order. Only the nodes whose variant has a reducer for it run.
 * - Every one runs on `snapshot`, the frozen snapshot from before the signal. No reducer sees what another decided
 *   for the same signal.
 * - A nested node's reducer gets its parent's instance in that snapshot as ctx.parent, and its key in its parent's
 *   Items as ctx.key.
 * - Every reducer runs. The results of those that decided nothing merge in that order (see Result.merge).
 * - `known` keeps each state's reducers by name (see {@link reducersOf}).
 * - With `byValue`, a decision whose next is of its node's variant with equal props counts as the node's instance
 *   (see {@link normalize}).
 *
 * @returns The merged refusal (Rejected or Error); Ignored when no reducer answered; otherwise the reduction.
 */
export function reduce(
  states: readonly StateDefinition[],
  snapshot: FlowSnapshot,
  signal: Signal,
  known: Map<string, TreeReducers>,
  byValue: boolean,
): Reduction | Result {
  const answers: Answer[] = [];
  const undecided: Result[] = [];
  const decided = new Map<string, Decided>();
  const name = signal[Symbol.toStringTag];
  for (const def of states) {
    const state = getName(def);
    for (const reducible of reducersOf(known, snapshot[state], state).signals[name] ?? []) {
      const { instance, path } = reducible;
      const where = () => `${pathName(path)}: the reducer of ${String(instance[VARIANT])} for ${name}`;
      const returned = runReducer(reducible, signal, snapshot, where, byValue);
      if (returned instanceof Result) {
        undecided.push(returned);
      } else {
        const node = decidedAt(decided, path);
        const answer: Answer = { ...returned, node, before: instance };
        node.answer = answer;
        answers.push(answer);
      }
    }
  }

  const merged = mergeResults(undecided);
  // Any refusal wins over every answer.
  if (merged.in(ResultKind.Rejected, ResultKind.Error)) {
    return merged;
  }
  // Otherwise an answer beats Ignored, so Ignored is the result only when no reducer answered.
  if (answers.length === 0) {
    // When no variant has a reducer, a bare Ignored would not tell whether the state or the signal is wrong.
    const variants = states.map((def) => String(snapshot[getName(def)][VARIANT]));
    return undecided.length > 0
      ? merged
      : Verdict.ignored("SF064", `no reducer for ${signal[Symbol.toStringTag]} in ${variants.join(", ")}`);
  }
  const declared = answers.filter((answer): answer is DeclaredAnswer => answer.transition !== null);
  return { decided, answers, declared };
}

/**
 * Runs the rows by which other states take `outcome`, an outcome with data that a handler answered inside a step. The
 * answering node folds it itself (see {@link fold}). The rows run on `stepStart`, the snapshot the step started from
 * (see {@link takeOutcome}).
 *
 * @returns The merged refusal (Rejected or Error), which refuses the step. Otherwise the answers, none when no node
 *   took the outcome.
 */
export function reduceOutcomeInStep(
  states: readonly StateDefinition[],
  stepStart: FlowSnapshot,
  outcome: OutcomeWithData,
  known: Map<string, TreeReducers>,
  byValue: boolean,
): Reduction | Result {
  // The answering node folds the outcome itself (see fold), so no node takes it by its own row here.
  const noOwnRow = () => false;
  const { reduction, undecided } = takeOutcome(states, stepStart, outcome, known, byValue, noOwnRow);
  const merged = mergeResults(undecided);
  return merged.in(ResultKind.Rejected, ResultKind.Error) ? merged : reduction;
}

/**
 * Runs the rows by which the answering node and other states take `outcome`, a background handler's outcome. The rows
 * run on `committed`, the committed snapshot (see {@link takeOutcome}). The answering node's own row answers as a
 * signal's row does, so it may move the node or declare a transition.
 *
 * @param logName - How the log names the outcome (`<handler id>:<outcome>`). The message of SF064, which says that
 *   no variant has a row for the outcome, names it.
 * @returns As {@link reduce} does for a signal: the merged refusal (Rejected or Error); Ignored when no row answered;
 *   otherwise the reduction.
 */
export function reduceBackgroundAnswer(
  states: readonly StateDefinition[],
  committed: FlowSnapshot,
  outcome: OutcomeWithData,
  logName: string,
  known: Map<string, TreeReducers>,
  byValue: boolean,
): Reduction | Result {
  const isAnsweringNode = (path: Path) => samePath(path, outcome.call.path);
  const { reduction, undecided } = takeOutcome(states, committed, outcome, known, byValue, isAnsweringNode);
  const merged = mergeResults(undecided);
  if (merged.in(ResultKind.Rejected, ResultKind.Error)) {
    return merged;
  }
  if (reduction.answers.length === 0) {
    // When no variant has a row for the outcome (SF064), the message names the variants: a bare Ignored would not tell
    // whether the state or the outcome is wrong.
    const variants = states.map((def) => String(committed[getName(def)][VARIANT]));
    return undecided.length > 0
      ? merged
      : Verdict.ignored("SF064", `no reducer for ${logName} in ${variants.join(", ")}`);
  }
  return reduction;
}

/**
 * Runs the rows of `outcome` that the nodes of `snapshot` have (see {@link reducersOf}), as a signal's reducers run
 * (see {@link reduce}), with the outcome's data in the place of the signal. The node at `outcome.call` answered it.
 * - The node for which `takesByOwnRow` holds takes it by its own row, which decides as a signal's row does, not held
 *   to a next only. It holds for the answering node of a background outcome (see reduceBackgroundAnswer), and for no
 *   node in a step, where that node folds it (see reduceOutcomeInStep).
 * - A row tied to a handler (see Reducible.tiedTo) runs for that handler's outcome only. One declared with the handler
 *   runs at the answering node only.
 * - A row under `outcomes` takes the outcome by its name. No node of a state that declares the name takes another
 *   node's outcome by it.
 * - Every other row decides a next only. A transition, a failed state or a call is an Error (see asNextOnly).
 *
 * @returns The answers as a reduction, and the results of the rows that decided nothing, unmerged.
 */
function takeOutcome(
  states: readonly StateDefinition[],
  snapshot: FlowSnapshot,
  { handler, name, data }: OutcomeWithData,
  known: Map<string, TreeReducers>,
  byValue: boolean,
  takesByOwnRow: (path: Path) => boolean,
): { reduction: Reduction; undecided: Result[] } {
  const answers: Answer[] = [];
  const undecided: Result[] = [];
  const decided = new Map<string, Decided>();
  for (const def of states) {
    const state = getName(def);
    for (const reducible of reducersOf(known, snapshot[state], state).outcomes[name] ?? []) {
      const { instance, path, tiedTo } = reducible;
      const byOwnRow = tiedTo === undefined ? takesByOwnRow(path) : tiedTo.declaredWithHandler;
      if (tiedTo === undefined) {
        // An outcome belongs to the node whose handler answered it. A row of its name in a state that declares the
        // name is the row of that state's own outcome: such a state is the answering node's, or another that one
        // `.holds()` entry lists with it (claimOutcomeNames in flow.ts).
        if (!byOwnRow && declaredOutcomeNames(instance[VARIANT][DEF]).has(name)) {
          continue;
        }
      } else if (tiedTo.handler !== handler || (tiedTo.declaredWithHandler && !takesByOwnRow(path))) {
        // A row tied to a handler takes that handler's outcome only. One declared with the handler runs at the
        // answering node only: the other nodes of its variant did not answer.
        continue;
      }
      const where = () => `${pathName(path)}: the row ${name} of ${String(instance[VARIANT])}`;
      const returned = runReducer(reducible, data, snapshot, where, byValue);
      const checked = returned instanceof Result || byOwnRow ? returned : asNextOnly(returned, where);
      if (checked instanceof Result) {
        undecided.push(checked);
        continue;
      }
      const node = decidedAt(decided, path);
      const answer: Answer = { ...checked, node, before: instance };
      node.answer = answer;
      answers.push(answer);
    }
  }
  const declared = answers.filter((answer): answer is DeclaredAnswer => answer.transition !== null);
  return { reduction: { decided, answers, declared }, undecided };
}

/**
 * `decision`, of a row by which another state takes an outcome, when it is a next only. An Error (SF056) when it is more:
 * a transition, a failed state or a call. The transition and the call belong to the signal reducers. A node that takes
 * an outcome stays as it was when its step is refused, as a node whose reducer declared no failed state does. `where`
 * names the row.
 */
function asNextOnly(decision: Decision, where: () => string): Decision | Result {
  if (decision.transition === null && decision.failed === undefined && decision.call === undefined) {
    return decision;
  }
  const what = decision.call === undefined ? "a transition or a failed" : "a call";
  return Verdict.error(new StateFlowError("SF056", `${where()} returned ${what}; it answers with next only`));
}

/**
 * Runs a node's row (see {@link Reducible}) in reducer scope on the node's instance. It gets `payload`, a signal or an
 * outcome's data, and a ctx that reads `snapshot`. Its return is read as the row's decision or as a result that decides
 * nothing (see {@link normalize}); its throw is its Error. `where` names the row in an Error's message.
 */
function runReducer(
  { reducer, instance, path, parent, key }: Reducible,
  payload: unknown,
  snapshot: FlowSnapshot,
  where: () => string,
  byValue: boolean,
): Decision | Result {
  try {
    const returned: unknown = runInReducer(() => reducer(instance, payload, reducerContext(snapshot, parent, key)));
    return normalize(returned, instance, where, keyedElement(parent, path), byValue);
  } catch (err) {
    return Verdict.error(err);
  }
}

/** A node of a tree whose variant has a row of a name, with what a run of that row reads. */
type Reducible = {
  /** A signal reducer, run with the signal, or a row of an outcome, run with the outcome's data. */
  reducer: (state: any, payload: any, ctx: ReducerContext) => unknown;
  /** The node's instance, which the row runs on. */
  instance: StateInstance;
  path: Path;
  /** The parent's instance, undefined at the top level: the reducer's ctx.parent. */
  parent: StateInstance | undefined;
  /** The node's key in its parent's Items, undefined at the top level and for a single nested state: ctx.key. */
  key: unknown;
  /**
   * For a row that takes the outcome of one handler only, that handler's id, and `declaredWithHandler`:
   * - true for the row a background handler's outcome carries in its declaration: the answering node's own row, which
   *   decides as a signal's row does;
   * - false for a row under `takes`, another node's, which decides a next only.
   * Undefined for a signal's row and for a row under `outcomes`, which takes an outcome by its name alone.
   */
  tiedTo?: { handler: string; declaredWithHandler: boolean };
};

/**
 * The rows of one top-level state's tree, by name, each name's in pre-order (see {@link addReducers}). They stay right
 * while the state holds `top` and no record in `unfilledRecords` is frozen:
 * - an instance is frozen and holds the same nested states for life;
 * - defineFlow may fill a variant's records after its instances exist. It fills them together, once, and freezes
 *   them. So a frozen record is a filled one, and an unfrozen signal record marks them all as unfilled.
 */
export type TreeReducers = {
  /** The top-level instance whose tree was walked. */
  top: StateInstance;
  /** The signal records of the tree that defineFlow had not filled yet when the tree was walked. */
  unfilledRecords: readonly object[];
  /** The rows of signals and facts, by message name: the engine reduces a fact as a signal. */
  signals: Record<string, Reducible[]>;
  /** The rows that decide a step by an outcome, by outcome name: under `outcomes` (ANSWER_ROWS in symbols.ts), of the
   * variant's own background handlers' outcomes, and under `takes` (see Reducible.tiedTo). */
  outcomes: Record<string, Reducible[]>;
};

/**
 * The rows of `top`'s tree, by name. `top` is the instance of the top-level state `state` in the snapshot a dispatch
 * reduces. The rows are those `known` keeps for the state while they are still right (see {@link TreeReducers}).
 * Otherwise one pre-order walk of the tree collects them, and `known` keeps them.
 */
function reducersOf(known: Map<string, TreeReducers>, top: StateInstance, state: string): TreeReducers {
  const kept = known.get(state);
  // The kept lists lack the rows of a record defineFlow filled since the walk.
  if (kept !== undefined && kept.top === top && kept.unfilledRecords.every((record) => !Object.isFrozen(record))) {
    return kept;
  }
  // No prototype, so a signal or an outcome named like an Object.prototype member finds no list there.
  const signals: Record<string, Reducible[]> = Object.create(null);
  const outcomes: Record<string, Reducible[]> = Object.create(null);
  const unfilledRecords: object[] = [];
  const visit = (instance: StateInstance, path: Path, parent: StateInstance | undefined, key: unknown): void => {
    const variant = instance[VARIANT];
    // Each record once, so a variant that many nodes share is checked once per dispatch.
    if (!isFlowDefined(variant) && !unfilledRecords.includes(variant[SIGNAL_REDUCERS])) {
      unfilledRecords.push(variant[SIGNAL_REDUCERS]);
    }
    const node = { instance, path, parent, key };
    addReducers(signals, variant[SIGNAL_REDUCERS], node);
    addReducers(signals, variant[FACT_REDUCERS], node);
    addReducers(outcomes, variant[ANSWER_ROWS], node);
    for (const { ref, spec } of Object.values(variant[HANDLERS])) {
      if (spec.on !== "background") {
        continue;
      }
      for (const [name, declared] of Object.entries(spec.outcomes)) {
        const row = rowOf(declared);
        if (row !== undefined) {
          outcomes[name] ??= [];
          outcomes[name].push({ ...node, reducer: row, tiedTo: { handler: ref.id, declaredWithHandler: true } });
        }
      }
    }
    for (const { handler, name, row } of takenRowsOf(variant)) {
      outcomes[name] ??= [];
      outcomes[name].push({ ...node, reducer: row, tiedTo: { handler, declaredWithHandler: false } });
    }
    for (const position of childPositions(instance)) {
      visit(valueAt(instance, position) as StateInstance, below(path, position), instance, positionKey(position));
    }
  };
  visit(top, topLevel(state), undefined, undefined);
  const tree = { top, unfilledRecords, signals, outcomes };
  known.set(state, tree);
  return tree;
}

/** Adds each row of `records`, one of a variant's records of rows by name, to `byName`, with its node. */
function addReducers(byName: Record<string, Reducible[]>, records: object, node: Omit<Reducible, "reducer">): void {
  const reducers = records as Readonly<Record<string, Reducible["reducer"]>>;
  // The record has no prototype (a variant gets it from build()), so for-in visits its own names only.
  for (const name in reducers) {
    byName[name] ??= [];
    byName[name].push({ ...node, reducer: reducers[name] });
  }
}

/**
 * The decided node at `path`. When `decided` does not hold it yet, it is made, with every ancestor it lacks.
 * - Answers come in pre-order, so a node made for an earlier answer, when it is on `path`, is the last entry below its
 *   parent.
 * - Positions compare by identity. The paths of one state's answers come from one walk in {@link reducersOf}, where a
 *   node's path extends its parent's with the same Position objects.
 */
function decidedAt(decided: Map<string, Decided>, path: Path): Decided {
  let node: Decided = decided.get(path.state) ?? { path: topLevel(path.state), answer: null, below: [] };
  decided.set(path.state, node);
  for (const [depth, position] of path.positions.entries()) {
    const last = node.below[node.below.length - 1];
    if (last?.position === position) {
      node = last.decided;
    } else {
      const made: Decided = {
        path: { state: path.state, positions: path.positions.slice(0, depth + 1) },
        answer: null,
        below: [],
      };
      node.below.push({ position, decided: made });
      node = made;
    }
  }
  return node;
}

/** An element of a keyed set. */
type KeyedElement = {
  key: unknown;
  /** The set's key function, which must map a row's new element to `key`. */
  keyFunction: (item: StateInstance) => unknown;
};

/**
 * The node at `path` as an element of a keyed set in `parent`, its parent's instance (undefined at the top level).
 * Undefined when no keyed set holds the node.
 */
function keyedElement(parent: StateInstance | undefined, path: Path): KeyedElement | undefined {
  const position = path.positions[path.positions.length - 1];
  if (parent === undefined || !("key" in position)) {
    return undefined;
  }
  const keyFunction = (Reflect.get(parent, position.prop) as Items<AnyDefinition, unknown>).key;
  return keyFunction === undefined ? undefined : { key: position.key, keyFunction };
}

/**
 * An Error naming `where` when `element` is a keyed-set element and `x`, which user code built for it, maps to another
 * key; null otherwise. The set's key function is user code, so it runs in reducer scope.
 */
function changedKey(where: string, x: StateInstance, element: KeyedElement | undefined): Result | null {
  if (element === undefined) {
    return null;
  }
  const key = runInReducer(() => element.keyFunction(x));
  return sameKey(key, element.key)
    ? null
    : Verdict.error(
        new StateFlowError("SF057", `${where} returned ${String(x)}, whose key ${keyString(key)} is not its own`),
      );
}

/**
 * A row's ctx.
 * - `parent`: the parent's instance in the row's snapshot; undefined at the top level.
 * - `key`: the node's key in the parent's Items; undefined at the top level and for a single nested state.
 * - The snapshot, under SNAPSHOT, which a definition called on ctx reads.
 * It is frozen, so a row's write to it fails. In strict-mode code the write throws, which is the row's Error.
 */
export function reducerContext(
  snapshot: FlowSnapshot,
  parent: StateInstance | undefined,
  key: unknown,
): ReducerContext {
  const read = (name: string): StateInstance => {
    const state = snapshot[name];
    if (state === undefined) {
      throw new StateFlowError("SF058", `No state ${name} in the flow`);
    }
    return state;
  };
  return Object.freeze(Object.defineProperty({ parent, key, read }, SNAPSHOT, { value: snapshot }));
}

/**
 * The return of a row that ran on `before`, its node's instance, read as the row's decision or as a result that decides
 * nothing:
 * - a StateResult's ignored, rejected or error decides nothing, and is returned as it is;
 * - a call (see StateResult.call) is a decision whose next is `before`;
 * - a StateResult's ok or transition is its decision, and an instance bare is an ok of it;
 * - props are an ok of an instance of the node's current variant, so a parser's throw is the row's Error;
 * - everything else is an Error: a promise (rows are synchronous), an instance of another state (a row decides its own
 *   node only), or a value that is neither a StateResult, an instance nor props.
 * In a keyed set, a new element, a temp state and a failed state must keep the element's key. A nested node's
 * transition is a decision like a top-level one's.
 *
 * With `byValue`, a next of `before`'s variant whose props equal `before`'s (see {@link sameProps}) is `before`, as if
 * the row had returned it, so the step changes nothing there. A temp state and a failed state stay as they are: the
 * failed step folds FAILURE only into a node it enters or updates, so a failed state with equal props still takes it.
 *
 * `where` names the row in an Error's message. It is a function, so the name is built for an Error only.
 */
function normalize(
  returned: unknown,
  before: StateInstance,
  where: () => string,
  element: KeyedElement | undefined,
  byValue: boolean,
): Decision | Result {
  let decision: Decision;
  // Unlike a fold's row (see foldOne), a signal's row may return a StateResult.
  if (returned instanceof StateResult) {
    // A call's StateResult carries no decision, so this comes first: its node stays as it is.
    if (returned.call !== null) {
      return { next: before, failed: undefined, transition: null, call: returned.call };
    }
    if (returned.answer === null) {
      return returned;
    }
    decision = returned.answer;
  } else {
    const returnedNode = readInstance(returned, before, where);
    if (returnedNode instanceof Result) {
      return returnedNode;
    }
    if (returnedNode === undefined) {
      return Verdict.error(new StateFlowError("SF060", `${where()} returned no StateResult, instance or props`));
    }
    decision = { next: returnedNode, failed: undefined, transition: null };
  }
  // Unlike a fold's row, a signal's row may decide another variant of its node's state, never another state.
  const def = before[VARIANT][DEF];
  if (decision.next[VARIANT][DEF] !== def) {
    return Verdict.error(
      new StateFlowError("SF061", `${where()} returned ${String(decision.next)}, not an instance of ${String(def)}`),
    );
  }
  // The definition check of the next state covers the temp state and the failed state too: StateResult.ok and
  // StateResult.transition take them of the next state's definition only.
  for (const decidedInstance of [decision.next, decision.transition?.temp, decision.failed]) {
    const changed = isState(decidedInstance) ? changedKey(where(), decidedInstance, element) : null;
    if (changed !== null) {
      return changed;
    }
  }
  const { next } = decision;
  return byValue && next !== before && next[VARIANT] === before[VARIANT] && sameProps(next, before)
    ? { ...decision, next: before }
    : decision;
}

/**
 * What a row that ran on `before` returned, read as an instance, as {@link normalize} and {@link foldOne} both read it:
 * - an instance is itself;
 * - props build an instance of `before`'s variant. A parser's throw is not caught here: the caller's try makes it the
 *   row's Error;
 * - a promise is an Error (SF059): rows are synchronous;
 * - a StateResult is undefined, as anything else is: only normalize reads one, before it calls this.
 */
function readInstance(
  returned: unknown,
  before: StateInstance,
  where: () => string,
): StateInstance | Result | undefined {
  if (isThenable(returned)) {
    // Read as props it would commit an instance with none; and its rejection, which nothing awaits, is swallowed.
    Promise.resolve(returned).catch(() => {});
    return Verdict.error(new StateFlowError("SF059", `${where()} returned a promise; reducers are synchronous`));
  }
  if (isState(returned)) {
    return returned;
  }
  // Props; a StateResult or an engine result is an object too, but no props.
  return typeof returned === "object" && returned !== null && !(returned instanceof Result)
    ? before[VARIANT](returned)
    : undefined;
}

/**
 * Whether `a` and `b` have the same own enumerable keys, with values equal by {@link sameData} under each. They are the
 * props of two instances, two plain records or arrays inside props, or two arguments one handler's builder made.
 */
export function sameProps(a: object, b: object): boolean {
  // A spread copies exactly the own enumerable props, symbol keys too (Object.keys leaves those out); the comparison
  // reads only the copies.
  const ownA = { ...a };
  const ownB = { ...b };
  const keys = Reflect.ownKeys(ownA);
  return (
    keys.length === Reflect.ownKeys(ownB).length &&
    keys.every((key) => Object.hasOwn(ownB, key) && sameData(Reflect.get(ownA, key), Reflect.get(ownB, key)))
  );
}

/**
 * Whether two values in props are equal for FlowConfig.equalAnswers "value":
 * - the same value by SameValueZero: === except that NaN equals NaN, which Object.is adds (Object.is alone would tell
 *   0 from -0);
 * - Boxes that wrap the same value, by === (see Box.equals), so two boxes of NaN differ;
 * - FrozenSets of one size whose elements the other has;
 * - FrozenMaps of one size whose keys the other has, with equal values;
 * - arrays of one length, and plain records, by {@link sameProps}.
 * Anything else is equal only by ===: an Items, any other object, and a nested state. A nested state's variant is no
 * own enumerable prop, so its props cannot tell two of its instances apart.
 */
function sameData(a: unknown, b: unknown): boolean {
  if (a === b || Object.is(a, b)) {
    return true;
  }
  if (isBox(a)) {
    return a.equals(b);
  }
  if (a instanceof FrozenSet) {
    // Empty when each set has every element of the other.
    return b instanceof FrozenSet && a.symmetricDifference(b).size === 0;
  }
  if (a instanceof FrozenMap) {
    return (
      b instanceof FrozenMap &&
      a.size === b.size &&
      [...a].every(([key, value]) => b.has(key) && sameData(value, b.get(key)))
    );
  }
  if (Array.isArray(a)) {
    // A hole is no key, so it equals only a hole; the length is no enumerable key, so it is compared on its own.
    return Array.isArray(b) && a.length === b.length && sameProps(a, b);
  }
  return isPlainObject(a) && isPlainObject(b) && !isState(a) && !isState(b) && sameProps(a, b);
}

/**
 * An outcome to fold into the node at `call.path`: an ok outcome with data that an enter, update or transition handler
 * of that call answered, or FAILURE, what led to a failed step, which the engine gives a node that step enters or
 * updates. Its row is `row`, or its variant's row `name` under `outcomes` (FAILURE's under `[FAILURE]`) when it has
 * none.
 */
export type OutcomeToFold = {
  /** The handler call whose node takes the outcome. */
  call: HandlerCall;
  /** The outcome's name, or FAILURE. */
  name: string | typeof FAILURE;
  /** The data the row gets. */
  data: unknown;
  /** The row that folds it: its declaration's (see OutcomeSpec.row), or the variant's `failure` row. */
  row?: Row;
};

/** An outcome with data that a handler answered, under its name, with the id of the handler that answered it, by
 * which other states' rows under `takes` take it: an ok outcome to fold, or a background handler's answer. */
export type OutcomeWithData = OutcomeToFold & { name: string; handler: string };

/** What {@link fold} gives back. */
export type FoldOutput = {
  /** The snapshot as folded, frozen. */
  snapshot: FlowSnapshot;
  /** Null when none failed; with `stopsAtFailure` the first failure, without it the merge of every failure. */
  failure: Result | null;
  /** The outcomes that folded, in their order. */
  taken: OutcomeToFold[];
};

/**
 * Folds `outcomes` into `snapshot`, the snapshot the step prepared, in their order. Each one's row gets the node as
 * folded so far, and what it returns takes the node's place.
 * - A failure is the step's failure (see {@link foldOne}). With `stopsAtFailure` it stops the fold.
 * - Without it, in the failed step, which commits whatever happens, the fold skips that outcome and goes on.
 * - When nothing folded it returns `snapshot` itself: the step tells by identity that a round changed nothing (runRound
 *   in step.ts).
 */
export function fold(
  snapshot: FlowSnapshot,
  outcomes: readonly OutcomeToFold[],
  { stopsAtFailure }: { stopsAtFailure: boolean },
): FoldOutput {
  let folded = snapshot;
  const failures: Result[] = [];
  const taken: OutcomeToFold[] = [];
  for (const outcome of outcomes) {
    const nodeOrFailure = foldOne(folded, outcome);
    if (nodeOrFailure instanceof Result) {
      failures.push(nodeOrFailure);
      if (stopsAtFailure) {
        break;
      }
    } else {
      folded = replaceAt(folded, outcome.call.path, nodeOrFailure);
      taken.push(outcome);
    }
  }
  return { snapshot: folded, failure: failures.length > 0 ? mergeResults(failures) : null, taken };
}

/**
 * The node at `call.path` in `snapshot` with the outcome folded in by its row (see OutcomeToFold). The row runs in
 * reducer scope with the node, the data, and a ctx that reads `snapshot` (the snapshot the step prepared, as folded so
 * far) and carries the node's key as ctx.key. An Error, the step's failure, when:
 * - the outcome has no row;
 * - the row throws, a parser's throw on its props included;
 * - it returns neither props nor an instance of the node's variant;
 * - its return changes a nested state, which changes only through a step, whose handlers run;
 * - in a keyed set, its return changes the element's key.
 */
function foldOne(snapshot: FlowSnapshot, { call, name, data, row }: OutcomeToFold): StateInstance | Result {
  const cur = instanceAt(snapshot, call.path) as StateInstance;
  const variant = cur[VARIANT];
  // How messages name the reducer: FAILURE is a symbol, whose string form would read Symbol(FAILURE).
  const label = typeof name === "string" ? name : "FAILURE";
  const where = `${call.name}: the row ${label} of ${String(variant)}`;
  const reducer = row ?? variant[FOLD_ROWS][name];
  if (reducer === undefined) {
    return Verdict.error(new StateFlowError("SF062", `${call.name}: ${String(variant)} has no row for ${label}`));
  }
  try {
    const parentPath = above(call.path);
    const parent = parentPath === undefined ? undefined : instanceAt(snapshot, parentPath);
    const returned: unknown = runInReducer(() => reducer(cur, data, reducerContext(snapshot, parent, call.key)));
    const returnedNode = readInstance(returned, cur, () => where);
    if (returnedNode instanceof Result) {
      return returnedNode;
    }
    // A fold's row keeps its node's variant: a StateResult (undefined here) or another variant is refused.
    if (returnedNode === undefined || returnedNode[VARIANT] !== variant) {
      const what = String(returnedNode ?? returned);
      return Verdict.error(
        new StateFlowError("SF061", `${where} returned ${what}, not an instance of ${String(variant)}`),
      );
    }
    if (!sameNestedStates(cur, returnedNode)) {
      return Verdict.error(
        new StateFlowError("SF063", `${where} changed a nested state; nested states change only through a step`),
      );
    }
    return changedKey(where, returnedNode, keyedElement(parent, call.path)) ?? returnedNode;
  } catch (err) {
    return Verdict.error(err);
  }
}
