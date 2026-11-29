/**
 * What a dispatch decides, prepared without touching the world: the plan of its reducers' answers and its checks
 * (prepareDispatch), the step between two snapshots (prepareStep), and the faces of a failed step and of a declared
 * transition's end. Nothing here runs a handler or commits. flow.ts, background.ts and abort.ts plan a dispatch with
 * it; step.ts and transition.ts prepare and check their steps with it.
 *
 * The words it takes from other modules:
 * - an answer (reducers.ts): what one reducer decided for its node, with the node's instance before the signal.
 * - an answer's next state (transition.ts): what its node holds once the dispatch has gone well.
 * - an answer's temp state (transition.ts): what a declaring node holds while its transition's work runs.
 * - an answer's failed state (transition.ts): what its node holds when a handler refused the step or the work failed.
 * - a declaring node (transition.ts): a node whose reducer answered with a declared transition.
 * - a transitional variant (state.ts): one a node holds only as the temp state of a declared transition.
 * - an asynchronous variant (state.ts): one a node enters only as the next state of a declared transition.
 * - a face (tree.ts): the committed snapshot with one side of every answer put in, such as every next state.
 * - to compose (tree.ts): to build one node of a face, with the answers below it put in at their positions.
 * - to adopt (tree.ts): to put an answer onto its node as a step has changed that node since its reducer ran.
 * - the failed step (step.ts, runFailedStep): the step that commits the failed states after a refusal.
 *
 * The four snapshots a dispatch is planned with, for a signal whose reducer answers `audio` with the next state muted,
 * the temp state muting and the failed state broken, while `video`'s reducer does not answer:
 * - committed: the states as they stand before the signal, `{ audio: unmuted, video: playing }`.
 * - nextFace: every answer at its next state, `{ audio: muted, video: playing }`.
 * - tempFace: every declaring node at its temp state and every other answer at its next state,
 *   `{ audio: muting, video: playing }`. It is the nextFace itself when no answer declares a transition.
 * - failedFace: every answer at its failed state, or as it was when it names none, `{ audio: broken, video: playing }`.
 *   The failed step commits it when a handler refuses the first step (see failPath in step.ts). failedFaceOf builds it.
 *
 * A Plan keeps the committed snapshot; its first step goes to the tempFace.
 */
import { madeDisposableBoxes } from "./box";
import { disposedValues } from "./disposal";
import type { StateFlowMeta } from "./meta";
import type { Answer, DeclaredAnswer, Reduction } from "./reducers";
import { type AskedCall, Result, Verdict } from "./result";
import { type FlowSnapshot, getName, isState, type StateInstance } from "./state";
import { VARIANT } from "./symbols";
import type { Transition } from "./transition";
import {
  type AsynchronousEntry,
  adopt,
  compose,
  diffNode,
  face,
  findAsynchronousEntryIn,
  findLostAnswer,
  findTransitional,
  findTransitionalIn,
  type HandlerCall,
  heldAt,
  instanceAt,
  type Path,
  type Place,
  pathName,
  placesIn,
  replaceAt,
  type StateChange,
  type TreeDiff,
  topLevel,
  within,
} from "./tree";
import { StateFlowError } from "./utils";

/**
 * A step prepared from one snapshot to another without touching the world (see prepareStep): the handler calls it
 * makes on the nodes of every state's tree, and the nodes it changes.
 */
export type Step = {
  from: FlowSnapshot;
  /** The snapshot the step prepared, frozen. Its handlers' arguments are built from it. It commits with the outcomes
   * with data of its update and enter handlers folded in, and with the other states' answers to them (see runStep in
   * step.ts). */
  to: FlowSnapshot;
  exit: HandlerCall[];
  update: HandlerCall[];
  /** Also the calls of the commit handlers, which are keyed like enter handlers. */
  enter: HandlerCall[];
  /** The calls the reducers of the step's signal asked for (see StateResult.call); empty in every other step. */
  call: AskedHandlerCall[];
  changes: StateChange[];
};

/** A call a reducer asked for (see StateResult.call): the node it runs on, and the handler with its arguments. */
type AskedHandlerCall = HandlerCall & { asked: AskedCall };

/** What the reducers of a dispatch decided, prepared without touching the world: the `committed` snapshot they ran
 * on, their reduction, and the first step, to the tempFace. prepareDispatch builds it; completeAbort (abort.ts) builds
 * it again on what committed during an abort's wait. */
export type Plan = { committed: FlowSnapshot; reduction: Reduction; first: Step };

/**
 * Plans what `reduction` decided: the first step, to the tempFace, with the calls the reducers asked for. `reduction`
 * holds the reducers' answers to a signal on `committed` (see reduce in reducers.ts). `aborted` are the transitions an
 * abort's dispatch aborts (see answeredBy in abort.ts); NOTHING_ABORTED (run.ts) for any other dispatch.
 *
 * @returns The reducers' refusal or Ignored; otherwise an Error for the first rule the answers break, so that nothing
 *   commits, checked in this order:
 *   - two answers decide one node (SF023, see {@link findConflict});
 *   - a node is left in a transitional variant (SF021), or a failed state would leave one in it (SF022);
 *   - a step of the plan enters an asynchronous variant (SF024, SF025, see {@link findAsynchronousEntryError});
 *   - a face of the plan breaks a DisposableBox rule (SF026 to SF028, see {@link findPlanBoxError}).
 *
 *   Otherwise the plan.
 */
export function prepareDispatch(
  meta: StateFlowMeta,
  committed: FlowSnapshot,
  reduction: Reduction | Result,
  aborted: readonly Transition[],
): Result | Plan {
  if (reduction instanceof Result) {
    return reduction;
  }
  const conflict = findConflict(reduction);
  if (conflict !== null) {
    return conflict;
  }
  const nextFace = face(committed, reduction.decided, (answer) => answer.next);
  const tempFace =
    reduction.declared.length === 0
      ? nextFace
      : face(committed, reduction.decided, (answer) => answer.transition?.temp ?? answer.next);
  const first = { ...prepareStep(meta, committed, tempFace), call: askedCalls(reduction) };
  // No node may stay in a transitional variant once every transition this dispatch leaves pending has reached its
  // next state; an abort's answers must leave the temp states of the transitions it aborts. The tempFace needs no
  // check: outside the declaring nodes it holds what the nextFace holds, and a temp state may hold transitional ones.
  const atNexts = reachedNext(nextFace, keptBy(meta, aborted));
  const left = findTransitionalIn(committed, atNexts);
  if (left !== null) {
    const variant = (instanceAt(atNexts, left) as StateInstance)[VARIANT];
    return Verdict.error(
      new StateFlowError(
        "SF021",
        `${pathName(left)} would be left in ${String(variant)}, a transitional variant, which commits only as the temp of a declared transition`,
      ),
    );
  }
  // Nor may a node stay in one in a failed state, as the failed step composes it.
  for (const answer of reduction.answers) {
    const failed = answer.failed;
    if (failed === undefined) {
      continue;
    }
    const found = findTransitional(answer.before, failedWithAnswersBelow(answer), answer.node.path);
    if (found !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF022",
          `${pathName(answer.node.path)}: its failed ${String(failed)} would leave ${pathName(found)} in a transitional variant`,
        ),
      );
    }
  }

  // The faces of the failed states, built once for both rules below. With no failed state named, the failedFace holds
  // the committed instances and is not built.
  const failedFace = reduction.answers.some((answer) => answer.failed !== undefined)
    ? failedFaceOf(committed, reduction)
    : null;
  // A failed end starts from the temp step's commit, which is not made yet. The tempFace stands in for it: a fold there
  // keeps every variant and nested state (SF061, SF063), and no other state's answer touches a node an end rebuilds
  // (SF031).
  const failedEnds = reduction.declared.map((declared) => ({
    declared,
    face: endFace(tempFace, declared, declared.failed),
  }));
  return (
    findAsynchronousEntryError(first, failedFace, failedEnds) ??
    findPlanBoxError(meta, first, failedFace, failedEnds, aborted) ?? { committed, reduction, first }
  );
}

/** A declared transition with the face of its failed end, planned from the tempFace (see prepareDispatch). */
type FailedEnd = { declared: DeclaredAnswer; face: FlowSnapshot };

/** Where the failedFace puts `answer`: at its failed state, or as it was when it names none. */
function atFailedState(answer: Answer): StateInstance {
  return answer.failed ?? answer.before;
}

/** The failedFace of `reduction`'s answers on `committed` (see the module's header). */
export function failedFaceOf(committed: FlowSnapshot, reduction: Reduction): FlowSnapshot {
  return face(committed, reduction.decided, atFailedState);
}

/** The failed state of `answer`, which names one, with each answer below its node placed as the failedFace places it. */
function failedWithAnswersBelow(answer: Answer): StateInstance {
  return compose(answer.node, atFailedState, answer.before);
}

/** The transitions pending on `meta`'s target that a dispatch aborting `aborted` leaves pending: every other one. */
function keptBy(meta: StateFlowMeta, aborted: readonly Transition[]): Transition[] {
  return meta.pending.filter((t) => !aborted.includes(t));
}

/**
 * Whether `answer` replaces or removes the node at `path`, its own node or one below it. It does when its next state,
 * its temp state or its failed state holds there another instance than its node held before the signal, which is the
 * instance its reducer saw.
 */
export function replaces(answer: Answer, path: Path): boolean {
  if (!within(path, answer.node.path)) {
    return false;
  }
  const below = path.positions.slice(answer.node.path.positions.length);
  const was = heldAt(answer.before, below);
  return [answer.next, answer.transition?.temp, answer.failed].some(
    (answered) => answered !== undefined && heldAt(answered, below) !== was,
  );
}

/** `snapshot` with the node of each transition of `kept` at its next state, as its end puts it there (see
 * endFace). */
function reachedNext(snapshot: FlowSnapshot, kept: readonly Transition[]): FlowSnapshot {
  return kept.reduce((reached, t) => endFace(reached, t.declared, t.declared.next), snapshot);
}

/**
 * The plan's conflict check: an Error when a reducer's answer replaced or removed a node below it whose own reducer
 * answered too, so two reducers would decide one state; null when there is none. An answer's next, temp and failed
 * states must each hold every answered node below it (see {@link findLostAnswer}).
 */
export function findConflict(reduction: Reduction): Result | null {
  for (const answer of reduction.answers) {
    for (const answered of [answer.next, answer.transition?.temp, answer.failed]) {
      const lost = isState(answered) ? findLostAnswer(answered, answer.node) : null;
      if (lost !== null) {
        return Verdict.error(
          new StateFlowError(
            "SF023",
            `${pathName(answer.node.path)} replaced or removed ${pathName(lost.path)}, whose own reducer also answered`,
          ),
        );
      }
    }
  }
  return null;
}

/**
 * The rule on entering an asynchronous variant: only the end of a declared transition into it enters one, since its
 * work is that variant's transition handlers. The variant's mark decides, whatever handlers are set. Every other step
 * of the plan is synchronous, so none of them may enter one:
 * - `first`, to the tempFace (SF024);
 * - the failed step after a refused `first`, to `failedFace`, null when no answer names a failed state (SF025);
 * - each declared transition's failed end, from the tempFace (SF025).
 *
 * An aborted transition that an abort's failed step ends at its failed state (see failedStepFace) has no step here:
 * the failedFace's step checks what that end keeps of it, and the plan that declared the transition checked its failed
 * end.
 *
 * @returns An Error for the first of them that enters one; null when none does.
 */
function findAsynchronousEntryError(
  first: Step,
  failedFace: FlowSnapshot | null,
  failedEnds: readonly FailedEnd[],
): Result | null {
  const entered = findAsynchronousEntryIn(first.from, first.to);
  if (entered !== null) {
    return Verdict.error(
      new StateFlowError("SF024", `${entering(entered)}, whose entry is asynchronous; declare a transition`),
    );
  }

  const steps: Array<{ from: FlowSnapshot; to: FlowSnapshot; where: string }> = [];
  if (failedFace !== null) {
    steps.push({ from: first.from, to: failedFace, where: "in the failed step" });
  }
  for (const failedEnd of failedEnds) {
    steps.push({ from: first.to, to: failedEnd.face, where: "at the failed end of the transition" });
  }

  for (const { from, to, where } of steps) {
    const asynchronous = findAsynchronousEntryIn(from, to);
    if (asynchronous !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF025",
          `${entering(asynchronous)}, whose entry is asynchronous, ${where}; declare a transition`,
        ),
      );
    }
  }
  return null;
}

/**
 * The DisposableBox rules (see DisposableBox) on every face the plan may commit:
 * - the first step's face and the failed step's, as failPath in step.ts builds it from `failedFace` (see
 *   {@link failedStepFace});
 * - each declared transition's end and failed end, planned from the tempFace.
 *
 * @returns An Error for the first face that breaks a rule of one face (see {@link findFaceBoxError}), or for an end
 *   that holds a box the temp step drops from the committed states, since that commit disposes it (SF026); null when
 *   none does.
 */
function findPlanBoxError(
  meta: StateFlowMeta,
  first: Step,
  failedFace: FlowSnapshot | null,
  failedEnds: readonly FailedEnd[],
  aborted: readonly Transition[],
): Result | null {
  // Fast path: while no DisposableBox was made, no face can hold one, so no further face is built.
  if (madeDisposableBoxes === 0) {
    return null;
  }

  const faces: Array<{ face: FlowSnapshot; where: string }> = [
    { face: first.to, where: failedEnds.length === 0 ? "in next" : "in temp" },
  ];
  if (failedFace !== null) {
    faces.push({ face: failedStepFace(meta, first.from, failedFace, aborted).face, where: "in the failed step" });
  }
  const ends = failedEnds.flatMap(({ declared, face: failedEnd }) => [
    { face: endFace(first.to, declared, declared.next), where: "at the end of the transition" },
    { face: failedEnd, where: "at the failed end of the transition" },
  ]);

  for (const { face, where } of [...faces, ...ends]) {
    const found = findFaceBoxError(face, where);
    if (found !== null) {
      return found;
    }
  }

  // Fast path: with no declared transition there are no ends, so the committed and temp places are not collected.
  if (ends.length === 0) {
    return null;
  }
  const temp = new Set(placesIn(first.to).map((place) => place.box.deref()));
  const committed = new Map(placesIn(first.from).map((place) => [place.box.deref(), place]));
  for (const { face: end, where } of ends) {
    for (const place of placesIn(end)) {
      const value = place.box.deref();
      const was = committed.get(value);
      if (was !== undefined && !temp.has(value)) {
        return Verdict.error(
          new StateFlowError(
            "SF026",
            `${placeName(place)} holds ${String(place.box)} ${where}, which the temp drops from ${placeName(was)}; the temp's commit disposes it`,
          ),
        );
      }
    }
  }
  return null;
}

/**
 * The DisposableBox rules of one face (see DisposableBox): an Error when `face` holds one box in two places (SF027) or
 * a box the engine disposed already (SF028); null when it holds neither. The Error names the places, and `where` names
 * the face. Two boxes are one by Box.equals, so the places are keyed by the boxed value.
 */
export function findFaceBoxError(face: FlowSnapshot, where: string): Result | null {
  // Fast path: while no DisposableBox was made, no face can hold one.
  if (madeDisposableBoxes === 0) {
    return null;
  }
  const seen = new Map<unknown, Place>();
  for (const place of placesIn(face)) {
    const value = place.box.deref();
    const twin = seen.get(value);
    if (twin !== undefined) {
      return Verdict.error(
        new StateFlowError(
          "SF027",
          `${placeName(twin)} and ${placeName(place)} hold ${String(place.box)} ${where}; a DisposableBox has one place in the states`,
        ),
      );
    }

    if (disposedValues.has(value)) {
      return Verdict.error(
        new StateFlowError(
          "SF028",
          `${placeName(place)} holds ${String(place.box)} ${where}, which the engine disposed already`,
        ),
      );
    }

    seen.set(value, place);
  }
  return null;
}

/** How an Error names `place`: the node's path as the log names it, then the prop (`link.conn`). */
function placeName(place: Place): string {
  return `${pathName(place.path)}.${place.prop}`;
}

/** "<path> enters <variant>", for the node at `path` entering `entered`. */
export function entering({ path, entered }: AsynchronousEntry): string {
  return `${pathName(path)} enters ${String(entered[VARIANT])}`;
}

/**
 * The face the failed step of a dispatch on `committed` commits, and whether it ended an aborted transition:
 * - `face`: `failedFace`, with each transition of `aborted` at its failed state where `failedFace` would leave its node
 *   in a transitional variant. `aborted` are the transitions an abort's dispatch aborts, so for any other dispatch it
 *   is `failedFace` itself.
 * - `movedAbortedToFailed`: whether it moved an aborted transition to its failed state. failPath (step.ts) then gives
 *   the failed step's FAILURE the kind "aborted".
 */
export function failedStepFace(
  meta: StateFlowMeta,
  committed: FlowSnapshot,
  failedFace: FlowSnapshot,
  aborted: readonly Transition[],
): { face: FlowSnapshot; movedAbortedToFailed: boolean } {
  // An aborted node whose abort answer names no failed state keeps its temp state in the failedFace, and a
  // transitional variant commits only as a temp state (abort.spec.ts, "whose failed face keeps the transitional
  // temp"). Each is looked at once the transitions the abort leaves pending have reached their next states, as for
  // SF021 (see prepareDispatch).
  const atNexts = reachedNext(failedFace, keptBy(meta, aborted));
  let stepFace = failedFace;
  let movedAbortedToFailed = false;
  for (const { declared } of aborted) {
    const { path } = declared.node;
    if (findTransitional(instanceAt(committed, path), instanceAt(atNexts, path) as StateInstance, path) !== null) {
      stepFace = endFace(stepFace, declared, declared.failed);
      movedAbortedToFailed = true;
    }
  }
  return { face: stepFace, movedAbortedToFailed };
}

/**
 * The step from `from` to `to`, a frozen snapshot, prepared without touching the world: each state's tree is diffed
 * node by node (see {@link diffNode}). Inside each tree, exits run children first and later siblings first, and
 * updates and enters run parents first. The states take their turns in the flow's order.
 */
export function prepareStep(meta: StateFlowMeta, from: FlowSnapshot, to: FlowSnapshot): Step {
  const exit: HandlerCall[] = [];
  const update: HandlerCall[] = [];
  const enter: HandlerCall[] = [];
  const changes: StateChange[] = [];
  for (const def of meta.states) {
    const state = getName(def);
    const tree: TreeDiff = { exit: [], update, enter, changes };
    diffNode(from[state], to[state], topLevel(state), undefined, tree);
    // diffNode collects in pre-order; reversed, this tree's exits run children first and later siblings first.
    exit.push(...tree.exit.reverse());
  }
  return { from, to, exit, update, enter, call: [], changes };
}

/**
 * The calls the answers of `reduction` ask for (see StateResult.call), in the order the reducers answered: the call
 * moment of the first step of their signal. Each runs on its node as its reducer saw it.
 */
export function askedCalls(reduction: Reduction): AskedHandlerCall[] {
  // `key` is read only by argument builders, which a call has none of.
  return reduction.answers.flatMap(({ node: { path }, before, call }) =>
    call === undefined ? [] : [{ path, name: pathName(path), instance: before, key: undefined, asked: call }],
  );
}

/**
 * `end`, the next state or a failed state that `declared`'s reducer answered, as the end puts it at the declaring node
 * of `from` (see {@link adopt}). The reducer built `end` beside the temp state, from the same instance. `from` holds
 * the temp state as it committed, with what changed in it since: the answers below it, the outcomes folded into it,
 * and the ends of the transitions below it.
 */
function adoptAt(from: FlowSnapshot, declared: DeclaredAnswer, end: StateInstance): StateInstance {
  // `from` holds the declaring node: it committed it, or it is an abort's failedFace that holds the transitional
  // node at or below it (see failPath in step.ts).
  const temp = instanceAt(from, declared.node.path) as StateInstance;
  return adopt(end, declared.transition.temp, temp);
}

/** `from` with `end` at the declaring node, adopted (see {@link adoptAt}): an end changes only that node. */
export function endFace(from: FlowSnapshot, declared: DeclaredAnswer, end: StateInstance): FlowSnapshot {
  return replaceAt(from, declared.node.path, adoptAt(from, declared, end));
}
