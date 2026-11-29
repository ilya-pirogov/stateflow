/**
 * Where the rows run, each in reducer scope. A row is what defineFlow gives a variant for one signal, fact or outcome:
 * it decides what the node becomes. A row is also called a reducer, and the names here use the word for rows of every
 * kind. The rows run here are:
 * - the signal reducers of every node in the flow's tree (top-level and nested states) whose variant has one. They run
 *   on the frozen snapshot from before the signal, and each return is read as an answer or a verdict (see reduce).
 * - the rows that fold, into their own nodes, the outcomes with data a step's handlers answer, and FAILURE's data in
 *   the failed step (see fold).
 * - the rows by which other states take an outcome, read as answers on the snapshot the step started from (see
 *   reduceOutcome).
 * - the row by which a node takes an outcome its background handler answered, read as an answer on the committed
 *   snapshot (see reduceOutcome).
 *
 * To fold is to take an outcome with data into the node whose handler answered it, by its variant's row of the
 * outcome's name. It happens inside the same step, and the node stays in its variant. When the enter handler of
 * `mic.opening` answers `gotStream({ stream })`, its row `gotStream: (mic, { stream }) => ({ ...mic, stream })` gives
 * the node an instance of `opening` that holds the stream, which the step commits (see {@link fold}).
 *
 * The words it takes from other modules:
 * - the failed step (step.ts, runFailedStep): the step that commits the failed states after a refusal.
 * - a background handler (outcomes.ts, BackgroundSpec): a handler that runs with the lock free and answers later, in a
 *   step of its own.
 */
import { isBox } from "./box";
import { FrozenMap, FrozenSet, type Items, keyString } from "./collections";
import { runInReducer } from "./reducer-scope";
import {
  type DeclaredTransition,
  mergeResults,
  type ReducerAnswer,
  Result,
  ResultKind,
  StateResult,
  Verdict,
} from "./result";
import type { ReducerContext, Signal } from "./signal";
import {
  type AnyDefinition,
  type FlowSnapshot,
  getName,
  isState,
  type StateDefinition,
  type StateInstance,
} from "./state";
import { DEF, type FAILURE, OUTCOME_ROWS, SIGNAL_REDUCERS, SNAPSHOT, VARIANT } from "./symbols";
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

/** What one row decided for its node: its ReducerAnswer, where the node stands, and the instance it ran on. */
export type Answer = ReducerAnswer & {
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
 * - Every reducer runs, and their verdicts merge in that order (see Result.merge). An answer counts as OK: a refusal
 *   wins over every answer, and an answer over Ignored.
 * - `known` keeps each state's reducers by name (see {@link reducersOf}).
 * - With `byValue`, an answer whose next is of its node's variant with equal props counts as the node's instance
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
  // The verdicts of the reducers that did not answer. The answers' OK takes part in the merge through the checks
  // below: a refusal among these verdicts wins over it, and it wins over their Ignored.
  const verdicts: Result[] = [];
  const decided = new Map<string, Decided>();
  const name = signal[Symbol.toStringTag];
  for (const def of states) {
    const state = getName(def);
    for (const reducible of reducersOf(known, snapshot[state], state).signals[name] ?? []) {
      const { instance, path } = reducible;
      const where = () => `${pathName(path)}: the reducer of ${String(instance[VARIANT])} for ${name}`;
      const outcome = runReducer(reducible, signal, snapshot, where, byValue);
      if (outcome instanceof Result) {
        verdicts.push(outcome);
      } else {
        const node = decidedAt(decided, path);
        const answer: Answer = { ...outcome, node, before: instance };
        node.answer = answer;
        answers.push(answer);
      }
    }
  }

  const merged = mergeResults(verdicts);
  if (merged.in(ResultKind.Rejected, ResultKind.Error)) {
    return merged;
  }
  if (answers.length === 0) {
    // When no variant has a reducer, a bare Ignored would not tell whether the state or the signal is wrong.
    const variants = states.map((def) => String(snapshot[getName(def)][VARIANT]));
    return verdicts.length > 0
      ? merged
      : Verdict.ignored("SF064", `no reducer for ${signal[Symbol.toStringTag]} in ${variants.join(", ")}`);
  }
  const declared = answers.filter((answer): answer is DeclaredAnswer => answer.transition !== null);
  return { decided, answers, declared };
}

/**
 * Runs the rows by which the states take an outcome that the node at `call` answered: the row of the outcome's name
 * that each node of `snapshot` has (see {@link reducersOf}). They run as a signal's reducers do (see {@link reduce}),
 * with the outcome's data in the place of the signal.
 * - The answering node takes the outcome only when a background handler answered it: then the node's own row answers
 *   as a signal's row, so it may move the node or declare a transition. Inside a step the node folds it (see
 *   {@link fold}).
 * - The other nodes of the answering node's state never take it (see the skip in the loop).
 * - Every node of another state answers with a next only. A transition, a failed state or a call is an Error (see
 *   asNextOnly).
 *
 * @param backgroundAnswerName - How the log names a background handler's answer (`<handler id>:<outcome>`); null for an
 *   outcome answered inside a step.
 * @returns The merged refusal (Rejected or Error), which refuses the step. For a background handler's answer no row
 *   took, Ignored, as for a signal. Otherwise the answers, none when no node took the outcome. A row that answers
 *   Ignored adds no answer.
 */
export function reduceOutcome(
  states: readonly StateDefinition[],
  snapshot: FlowSnapshot,
  { call, name, data }: OutcomeWithData,
  backgroundAnswerName: string | null,
  known: Map<string, TreeReducers>,
  byValue: boolean,
): Reduction | Result {
  const answers: Answer[] = [];
  const verdicts: Result[] = [];
  const decided = new Map<string, Decided>();
  const answeringState = call.instance[VARIANT][DEF];
  for (const def of states) {
    const state = getName(def);
    for (const reducible of reducersOf(known, snapshot[state], state).outcomes[name] ?? []) {
      const { instance, path } = reducible;
      const takenByOwnRow = backgroundAnswerName !== null && samePath(path, call.path);
      // An outcome belongs to the node whose handler answered it, so no other node of its state takes it
      // (outcomes.spec.ts, "a sibling of the same state does not take a node's outcome").
      if (instance[VARIANT][DEF] === answeringState && !takenByOwnRow) {
        continue;
      }
      const where = () => `${pathName(path)}: the row ${name} of ${String(instance[VARIANT])}`;
      const returned = runReducer(reducible, data, snapshot, where, byValue);
      const verdict = returned instanceof Result || takenByOwnRow ? returned : asNextOnly(returned, where);
      if (verdict instanceof Result) {
        verdicts.push(verdict);
        continue;
      }
      const node = decidedAt(decided, path);
      const answer: Answer = { ...verdict, node, before: instance };
      node.answer = answer;
      answers.push(answer);
    }
  }
  const merged = mergeResults(verdicts);
  if (merged.in(ResultKind.Rejected, ResultKind.Error)) {
    return merged;
  }
  if (backgroundAnswerName !== null && answers.length === 0) {
    // As for a signal (see reduce): the merged Ignored when some row ran, or SF064 naming the variants when none
    // took it.
    const variants = states.map((def) => String(snapshot[getName(def)][VARIANT]));
    return verdicts.length > 0
      ? merged
      : Verdict.ignored("SF064", `no reducer for ${backgroundAnswerName} in ${variants.join(", ")}`);
  }
  const declared = answers.filter((answer): answer is DeclaredAnswer => answer.transition !== null);
  return { decided, answers, declared };
}

/**
 * `answer`, of a row by which another state takes an outcome, when it is a next only. An Error (SF056) when it is more:
 * a transition, a failed state or a call. The transition and the call belong to the signal reducers. A node that takes
 * an outcome stays as it was when its step is refused, as a node whose reducer declared no failed state does. `where`
 * names the row.
 */
function asNextOnly(answer: ReducerAnswer, where: () => string): ReducerAnswer | Result {
  if (answer.transition === null && answer.failed === undefined && answer.call === undefined) {
    return answer;
  }
  const what = answer.call === undefined ? "a transition or a failed" : "a call";
  return Verdict.error(new StateFlowError("SF056", `${where()} returned ${what}; it answers with next only`));
}

/**
 * Runs a node's row (see {@link Reducible}) in reducer scope on the node's instance. It gets `payload`, a signal or an
 * outcome's data, and a ctx that reads `snapshot`. Its return is read as the node's answer or the verdict it gives (see
 * {@link normalize}); its throw is its Error. `where` names the row in an Error's message.
 */
function runReducer(
  { reducer, instance, path, parent, key }: Reducible,
  payload: unknown,
  snapshot: FlowSnapshot,
  where: () => string,
  byValue: boolean,
): ReducerAnswer | Result {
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
};

/**
 * The rows of one top-level state's tree, by name, each name's in pre-order (see {@link addReducers}). They stay right
 * while the state holds `top` and defineFlow has filled none of `unfilledRecords`:
 * - an instance is frozen and holds the same nested states for life;
 * - defineFlow fills a variant's two row records once, and freezes them.
 */
export type TreeReducers = {
  /** The top-level instance whose tree was walked. */
  top: StateInstance;
  /** The signal records of the tree that defineFlow had not filled yet when the tree was walked. */
  unfilledRecords: readonly object[];
  /** The signal reducers, by signal name. */
  signals: Record<string, Reducible[]>;
  /** The rows by which a variant takes outcomes, by outcome name. */
  outcomes: Record<string, Reducible[]>;
};

/**
 * The rows of `top`'s tree, by name. `top` is the instance of the top-level state `state` in the snapshot a dispatch
 * reduces. The rows are those `known` keeps for the state while they are still right (see {@link TreeReducers}).
 * Otherwise one pre-order walk of the tree collects them, and `known` keeps them.
 */
function reducersOf(known: Map<string, TreeReducers>, top: StateInstance, state: string): TreeReducers {
  const kept = known.get(state);
  // A record that defineFlow filled since the walk is frozen now, and the kept lists lack its rows.
  if (kept !== undefined && kept.top === top && kept.unfilledRecords.every((record) => !Object.isFrozen(record))) {
    return kept;
  }
  // No prototype, so a signal or an outcome named like an Object.prototype member finds no list there.
  const signals: Record<string, Reducible[]> = Object.create(null);
  const outcomes: Record<string, Reducible[]> = Object.create(null);
  const unfilledRecords: object[] = [];
  const visit = (instance: StateInstance, path: Path, parent: StateInstance | undefined, key: unknown): void => {
    const variant = instance[VARIANT];
    // Each record once, so a variant that many nodes share is checked once per dispatch. defineFlow freezes a
    // variant's outcome rows together with its signal record, so the signal record tells for both.
    if (!Object.isFrozen(variant[SIGNAL_REDUCERS]) && !unfilledRecords.includes(variant[SIGNAL_REDUCERS])) {
      unfilledRecords.push(variant[SIGNAL_REDUCERS]);
    }
    const node = { instance, path, parent, key };
    addReducers(signals, variant[SIGNAL_REDUCERS], node);
    addReducers(outcomes, variant[OUTCOME_ROWS], node);
    for (const position of childPositions(instance)) {
      visit(valueAt(instance, position) as StateInstance, below(path, position), instance, positionKey(position));
    }
  };
  visit(top, topLevel(state), undefined, undefined);
  const tree = { top, unfilledRecords, signals, outcomes };
  known.set(state, tree);
  return tree;
}

/** Adds each row of `records`, a variant's signal reducers or its rows of outcomes, to `byName`, with its node. */
function addReducers(byName: Record<string, Reducible[]>, records: object, node: Omit<Reducible, "reducer">): void {
  const reducers = records as Readonly<Record<string, Reducible["reducer"]>>;
  // The record has no prototype (a variant gets it from build()), so for-in visits its own names only; and no symbol,
  // so FAILURE's reducer, which the engine runs only for a failed step's own nodes, has no list.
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
 * The return of a row that ran on `before`, its node's instance, read as the node's answer or as the verdict it gives:
 * - a StateResult's ignored, rejected or error is its verdict;
 * - a call (see StateResult.call) is an answer whose next is `before`;
 * - a StateResult's ok or transition is its answer, and an instance bare is an ok of it;
 * - props are an ok of an instance of the node's current variant, so a parser's throw is the row's Error;
 * - everything else is an Error: a promise (rows are synchronous), an instance of another state (a row decides its own
 *   node only), or a value that is neither a StateResult, an instance nor props.
 * In a keyed set, a new element, a temp state and a failed state must keep the element's key. A nested node's
 * transition is an answer like a top-level one's.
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
): ReducerAnswer | Result {
  if (isThenable(returned)) {
    // Read as props it would commit an instance with none; and its rejection, which nothing awaits, is swallowed.
    Promise.resolve(returned).catch(() => {});
    return Verdict.error(new StateFlowError("SF059", `${where()} returned a promise; reducers are synchronous`));
  }
  let answer: ReducerAnswer;
  if (returned instanceof StateResult) {
    // A call has no answer of its own, so this comes first: its node stays as it is.
    if (returned.call !== null) {
      return { next: before, failed: undefined, transition: null, call: returned.call };
    }
    if (returned.answer === null) {
      return returned;
    }
    answer = returned.answer;
  } else if (isState(returned)) {
    answer = { next: returned, failed: undefined, transition: null };
  } else if (typeof returned === "object" && returned !== null && !(returned instanceof Result)) {
    // Props; a StateResult or an engine result is an object too, but no props.
    answer = { next: before[VARIANT](returned), failed: undefined, transition: null };
  } else {
    return Verdict.error(new StateFlowError("SF060", `${where()} returned no StateResult, instance or props`));
  }
  const def = before[VARIANT][DEF];
  if (answer.next[VARIANT][DEF] !== def) {
    return Verdict.error(
      new StateFlowError("SF061", `${where()} returned ${String(answer.next)}, not an instance of ${String(def)}`),
    );
  }
  // The definition check of the next state covers the temp state and the failed state too: StateResult.ok and
  // StateResult.transition take them of the next state's definition only.
  for (const answeredInstance of [answer.next, answer.transition?.temp, answer.failed]) {
    const changed = isState(answeredInstance) ? changedKey(where(), answeredInstance, element) : null;
    if (changed !== null) {
      return changed;
    }
  }
  const { next } = answer;
  return byValue && next !== before && next[VARIANT] === before[VARIANT] && sameProps(next, before)
    ? { ...answer, next: before }
    : answer;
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
 * An outcome to fold into the node at `call.path` by its variant's row `name`: an ok outcome with data that an enter,
 * update or transition handler of that call answered, or FAILURE, which the engine gives a node the failed step enters
 * or updates.
 */
export type OutcomeToFold = {
  /** The handler call whose node takes the outcome. */
  call: HandlerCall;
  /** The name of the row that folds it. */
  name: string | typeof FAILURE;
  /** The data the row gets. */
  data: unknown;
};

/** An ok outcome with data that an enter, update or transition handler answered: an outcome to fold, under its
 * name. */
export type OutcomeWithData = OutcomeToFold & { name: string };

/**
 * Folds `outcomes` into `snapshot`, the snapshot the step prepared, in their order. Each one's row gets the node as
 * folded so far, and what it returns takes the node's place.
 * - A failure is the step's failure (see {@link foldOne}). With `stopsAtFailure` it stops the fold.
 * - Without it, in the failed step, which commits whatever happens, the fold skips that outcome and goes on.
 * - When nothing folded it returns `snapshot` itself: the step tells by identity that a round changed nothing (runStep
 *   in step.ts).
 *
 * @returns
 * - `snapshot`: the snapshot as folded, frozen.
 * - `failure`: null when none failed; with `stopsAtFailure` the first failure, without it the merge of every failure.
 * - `taken`: the outcomes that folded, in their order.
 */
export function fold(
  snapshot: FlowSnapshot,
  outcomes: readonly OutcomeToFold[],
  stopsAtFailure: boolean,
): { snapshot: FlowSnapshot; failure: Result | null; taken: OutcomeToFold[] } {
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
 * The node at `call.path` in `snapshot` with the outcome folded in by its variant's row `name`. The row runs in reducer
 * scope with the node, the data, and a ctx that reads `snapshot` (the snapshot the step prepared, as folded so far)
 * and carries the node's key as ctx.key. An Error, the step's failure, when:
 * - the variant has no row of that name;
 * - the row throws, a parser's throw on its props included;
 * - it returns neither props nor an instance of the node's variant;
 * - its return changes a nested state, which changes only through a step, whose handlers run;
 * - in a keyed set, its return changes the element's key.
 */
function foldOne(snapshot: FlowSnapshot, { call, name, data }: OutcomeToFold): StateInstance | Result {
  const cur = instanceAt(snapshot, call.path) as StateInstance;
  const variant = cur[VARIANT];
  // How messages name the reducer: FAILURE is a symbol, whose string form would read Symbol(FAILURE).
  const label = typeof name === "string" ? name : "FAILURE";
  const where = `${call.name}: the row ${label} of ${String(variant)}`;
  const reducer = variant[OUTCOME_ROWS][name];
  if (reducer === undefined) {
    return Verdict.error(new StateFlowError("SF062", `${call.name}: ${String(variant)} has no row for ${label}`));
  }
  try {
    const parentPath = above(call.path);
    const parent = parentPath === undefined ? undefined : instanceAt(snapshot, parentPath);
    const returned: unknown = runInReducer(() => reducer(cur, data, reducerContext(snapshot, parent, call.key)));
    if (isThenable(returned)) {
      Promise.resolve(returned).catch(() => {});
      return Verdict.error(new StateFlowError("SF059", `${where} returned a promise; reducers are synchronous`));
    }
    // Props, like a signal reducer's; a StateResult or an engine result is an object too, but no props.
    const returnedNode =
      typeof returned === "object" && returned !== null && !isState(returned) && !(returned instanceof Result)
        ? variant(returned)
        : returned;
    if (!isState(returnedNode) || returnedNode[VARIANT] !== variant) {
      return Verdict.error(
        new StateFlowError("SF061", `${where} returned ${String(returnedNode)}, not an instance of ${String(variant)}`),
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
