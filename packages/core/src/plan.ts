/**
 * What a dispatch decides, prepared without touching the world: the plan of its reducers' answers and its checks
 * (prepareDispatch), the step between two snapshots (prepareStep), a round's update calls (updateCalls), and the
 * failedFace. Nothing here runs a handler or commits. flow.ts, background.ts and abort.ts plan a dispatch with it;
 * step.ts, failed-step.ts, transition-start.ts and transition-end.ts prepare and check their steps with it.
 *
 * Its words, defined at the top of index.ts: an answer, its next, temp and failed states, a declaring node, a plan, a
 * face, to compose, a step, the failed step, a transitional and an asynchronous variant.
 *
 * The four snapshots of a dispatch, for a signal whose row answers `audio` with the next state muted, the temp state
 * muting and the failed state broken, while `meter`'s row does not answer:
 * - committed: the states as they stand before the signal, `{ audio: unmuted, meter: idle }`.
 * - nextFace: every answer at its next state, `{ audio: muted, meter: idle }`.
 * - tempFace: every declaring node at its temp state and every other answer at its next state,
 *   `{ audio: muting, meter: idle }`. It is the nextFace itself when no answer declares a transition.
 * - failedFace: every answer at its failed state, or as it was when it names none, `{ audio: broken, meter: idle }`.
 *   The failed step commits it when a handler refuses the first step (see failPath in failed-step.ts).
 *
 * A Plan stores the committed snapshot, the reduction and the first step, which goes to the tempFace, and no face. Its
 * draft holds the faces the checks read (see Draft). The steps that need a face build it again: the failed step
 * (failedFaceOf) and the ends of the transitions (endFace in tree.ts).
 *
 * An abort's dispatch edits the draft before the same checks run: it replaces afterEndsFace and failedStepFace (see
 * prepareAbort in abort.ts).
 */
import { madeDisposableBoxes } from "./box";
import { disposedValues } from "./disposal";
import type { StateFlowMeta } from "./meta";
import type { Answer, DeclaredAnswer, Reduction } from "./reducers";
import { type AskedCall, type Result, Verdict } from "./result";
import { type FlowSnapshot, getName, isState, type StateInstance } from "./state";
import { VARIANT } from "./symbols";
import {
  type AsynchronousEntry,
  below,
  childPositions,
  compose,
  diffNode,
  endFace,
  type Face,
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
  positionKey,
  type StateChange,
  type TreeDiff,
  topLevel,
  valueAt,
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
  /** The nodes the step gives another instance of their variant. A round's update handlers run on more nodes (see
   * updateCalls). */
  update: HandlerCall[];
  /** The enter handlers run on these calls before the commit, and the commit handlers after it: both run on the nodes
   * the step enters (see runCommitHandlers in step.ts). */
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
 * Plans what `reduction` decided, then checks the plan. `reduction` holds the reducers' answers to a signal on
 * `committed` (see reduce in reducers.ts). A caller handles the reducers' own refusal or Ignored before it plans.
 *
 * @returns The plan; or an Error, so that nothing commits:
 *   - when two answers decide one node (SF023, see {@link findConflict});
 *   - for the first rule the plan breaks (see {@link checkPlan}).
 */
export function prepareDispatch(meta: StateFlowMeta, committed: FlowSnapshot, reduction: Reduction): Plan | Result {
  // Checked before the faces are built: compose (tree.ts) needs each answered node to stand in the states that the
  // answers above it give.
  const conflict = findConflict(reduction);
  if (conflict !== null) {
    return conflict;
  }
  const draft = draftPlan(meta, committed, reduction);
  return checkPlan(committed, reduction, draft) ?? { committed, reduction, first: draft.first };
}

/** A plan before its checks: its first step, and the faces the checks read (see checkPlan). */
type Draft = {
  /** The first step, to the tempFace, with the calls the reducers asked for. */
  first: Step;
  /** The states once every pending transition reached its next state, where no node may be left in a transitional
   * variant. A send's is the nextFace: no transition is pending while it runs. */
  afterEndsFace: Face;
  /** The face the check on asynchronous variants reads for the failed step. Null when no answer names a failed state:
   * the failed step then commits the committed states again, which no check needs to read. */
  failedFace: Face | null;
  /** The whole face the failed step commits, which the DisposableBox rules read. Null with failedFace. A send's is the
   * failedFace. */
  failedStepFace: Face | null;
  /** The failed end of each declared transition. */
  failedEndFaces: FailedEndFace[];
};

/** A declared transition with the face of its failed end, planned from the tempFace (see draftPlan). */
type FailedEndFace = { declared: DeclaredAnswer; face: Face };

/** The first step of `reduction`'s answers on `committed`, and the faces the checks read, as a send has them. */
export function draftPlan(meta: StateFlowMeta, committed: FlowSnapshot, reduction: Reduction): Draft {
  const nextFace = face(committed, reduction.decided, (answer) => answer.next);
  const tempFace =
    reduction.declared.length === 0
      ? nextFace
      : face(committed, reduction.decided, (answer) => answer.transition?.temp ?? answer.next);
  const failedFace = reduction.answers.some((answer) => answer.failed !== undefined)
    ? failedFaceOf(committed, reduction)
    : null;
  // A failed end starts from the temp step's commit, which is not made yet. The tempFace stands in for it, since
  // nothing the temp step does changes what a failed end rebuilds:
  // - a fold keeps its node's variant (foldOne in reducers.ts, SF061);
  // - a fold keeps its node's nested states (foldOne in reducers.ts, SF063);
  // - no other state's row answers for a node an end rebuilds (findAnswerError in outcome-answers.ts, SF031).
  const failedEndFaces = reduction.declared.map((declared) => ({
    declared,
    face: endFace(tempFace, declared, declared.failed),
  }));
  const first = { ...prepareStep(meta, committed, tempFace), call: askedCalls(reduction) };
  return { first, afterEndsFace: nextFace, failedFace, failedStepFace: failedFace, failedEndFaces };
}

/**
 * The rules the plan of `reduction` on `committed` must keep, checked on the faces of `draft` in this order, after
 * the check that no two answers decide one node (SF023, see {@link findConflict}):
 * - no node is left in a transitional variant (SF021), and no failed state leaves one in it (SF022);
 * - no step of the plan enters an asynchronous variant (SF024, SF025, see {@link findAsynchronousEntryError});
 * - no face of the plan breaks a DisposableBox rule (SF026 to SF028, see {@link findPlanBoxError}).
 *
 * @returns An Error for the first rule broken; null when the plan keeps them all.
 */
export function checkPlan(
  committed: FlowSnapshot,
  reduction: Reduction,
  { first, afterEndsFace, failedFace, failedStepFace, failedEndFaces }: Draft,
): Result | null {
  // Refused: a node left in a transitional variant once every transition reached its next state, since such a variant
  // commits only as a temp state (SF021). The tempFace needs no check: outside the declaring nodes it holds what the
  // nextFace holds, and a temp state may hold transitional ones.
  const left = findTransitionalIn(committed, afterEndsFace);
  if (left !== null) {
    const variant = (instanceAt(afterEndsFace, left) as StateInstance)[VARIANT];
    return Verdict.error(
      new StateFlowError(
        "SF021",
        `${pathName(left)} would be left in ${String(variant)}, a transitional variant, which commits only as the temp of a declared transition`,
      ),
    );
  }
  // Refused: a failed state that leaves a node in a transitional variant, as the failed step composes it (SF022).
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
  return (
    findAsynchronousEntryError(first, failedFace, failedEndFaces) ??
    findPlanBoxError(first, failedStepFace, failedEndFaces)
  );
}

/** Where the failedFace puts `answer`: at its failed state, or as it was when it names none. */
function atFailedState(answer: Answer): StateInstance {
  return answer.failed ?? answer.before;
}

/** The failedFace of `reduction`'s answers on `committed` (see the module's header). */
export function failedFaceOf(committed: FlowSnapshot, reduction: Reduction): Face {
  return face(committed, reduction.decided, atFailedState);
}

/** The failed state of `answer`, which names one, with each answer below its node placed as the failedFace places it. */
function failedWithAnswersBelow(answer: Answer): StateInstance {
  return compose(answer.node, atFailedState, answer.before);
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

/**
 * The plan's conflict check: an Error when a reducer's answer replaced or removed a node below it whose own reducer
 * answered too, so two reducers would decide one state (SF023); null when there is none. An answer's next, temp and
 * failed states must each hold every answered node below it (see {@link findLostAnswer}).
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
 * An abort's failed step is checked here as the step to `failedFace`: why that is enough is beside
 * abortFailedStepFace in abort-plan.ts.
 *
 * @returns An Error for the first of them that enters one; null when none does.
 */
function findAsynchronousEntryError(
  first: Step,
  failedFace: Face | null,
  failedEndFaces: readonly FailedEndFace[],
): Result | null {
  const entered = findAsynchronousEntryIn(first.from, first.to);
  if (entered !== null) {
    return Verdict.error(
      new StateFlowError("SF024", `${entering(entered)}, whose entry is asynchronous; declare a transition`),
    );
  }

  const failedSteps: Array<{ from: FlowSnapshot; to: FlowSnapshot; where: string }> = [];
  if (failedFace !== null) {
    failedSteps.push({ from: first.from, to: failedFace, where: "in the failed step" });
  }
  for (const failedEnd of failedEndFaces) {
    failedSteps.push({ from: first.to, to: failedEnd.face, where: "at the failed end of the transition" });
  }

  for (const { from, to, where } of failedSteps) {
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

/** A face the plan may commit, with how an Error names it: "in the failed step", for example. */
type NamedFace = { face: Face; where: string };

/**
 * The DisposableBox rules (see DisposableBox) on every face the plan may commit:
 * - no face may hold one box in two places, or a box the engine disposed already (SF027, SF028, see
 *   {@link findFaceBoxError});
 * - no end may hold a box the temp step drops from the committed states, which that commit disposes (SF026, see
 *   {@link findBoxDroppedByTemp}).
 *
 * The faces, in the order they are checked: the first step's; the failed step's when an answer names a failed state;
 * each declared transition's end and failed end, planned from the tempFace.
 *
 * @returns An Error for the first face that breaks a rule, in that order; null when none does.
 */
function findPlanBoxError(
  first: Step,
  failedStepFace: Face | null,
  failedEndFaces: readonly FailedEndFace[],
): Result | null {
  // Fast path: while no DisposableBox was made, no face can hold one, so no face is built.
  if (madeDisposableBoxes === 0) {
    return null;
  }
  // A dispatch has one failed end per declared transition. With one, its first step goes to the temp states.
  const declaresTransition = failedEndFaces.length > 0;
  const stepFaces: NamedFace[] = [{ face: first.to, where: declaresTransition ? "in temp" : "in next" }];
  if (failedStepFace !== null) {
    stepFaces.push({ face: failedStepFace, where: "in the failed step" });
  }
  const endFaces = failedEndFaces.flatMap(({ declared, face: failedEnd }) => [
    { face: endFace(first.to, declared, declared.next), where: "at the end of the transition" },
    { face: failedEnd, where: "at the failed end of the transition" },
  ]);
  for (const { face, where } of [...stepFaces, ...endFaces]) {
    const found = findFaceBoxError(face, where);
    if (found !== null) {
      return found;
    }
  }
  return findBoxDroppedByTemp(first, endFaces);
}

/**
 * The rule that the temp step's commit disposes the boxes it drops: an Error when one of `endFaces` holds a box that
 * the temp step `first` drops from the committed states (SF026); null when none does.
 */
function findBoxDroppedByTemp(first: Step, endFaces: readonly NamedFace[]): Result | null {
  // Fast path: with no declared transition there are no ends, so the committed and temp places are not collected.
  if (endFaces.length === 0) {
    return null;
  }
  const temp = new Set(placesIn(first.to).map((place) => place.box.deref()));
  const committed = new Map(placesIn(first.from).map((place) => [place.box.deref(), place]));
  for (const { face: end, where } of endFaces) {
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
 * The DisposableBox rules of one snapshot a step may commit, a face or one with outcomes folded in (see
 * DisposableBox): an Error when `snapshot` holds one box in two places (SF027) or a box the engine disposed already
 * (SF028); null when it holds neither. The Error names the places, and `where` names the snapshot. Two boxes are one by
 * Box.equals, so the places are keyed by the boxed value.
 */
export function findFaceBoxError(snapshot: FlowSnapshot, where: string): Result | null {
  // Fast path: while no DisposableBox was made, no snapshot can hold one.
  if (madeDisposableBoxes === 0) {
    return null;
  }
  const seen = new Map<unknown, Place>();
  for (const place of placesIn(snapshot)) {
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
 * The update calls of a round from `from` to `to`: every node of `to` that `from` holds at the same path in the same
 * variant, whether the round changed it or not. An update handler's builder may read other states (see UpdateSpec);
 * runMoment (step.ts) decides by comparing the arguments built on both snapshots. Parents first, the states in the
 * flow's order.
 */
export function updateCalls(meta: StateFlowMeta, from: FlowSnapshot, to: FlowSnapshot): HandlerCall[] {
  const calls: HandlerCall[] = [];
  for (const def of meta.states) {
    const state = getName(def);
    addUpdateCalls(from[state], to[state], topLevel(state), undefined, calls);
  }
  return calls;
}

/** Adds to `calls` the update call of `next`, the node at `path`, when `prev` is of its variant; then those below. */
function addUpdateCalls(
  prev: StateInstance | undefined,
  next: StateInstance | undefined,
  path: Path,
  key: unknown,
  calls: HandlerCall[],
): void {
  if (prev !== undefined && next !== undefined && prev[VARIANT] === next[VARIANT]) {
    calls.push({ path, name: pathName(path), instance: next, key });
  }
  for (const position of childPositions(next)) {
    addUpdateCalls(
      valueAt(prev, position),
      valueAt(next, position),
      below(path, position),
      positionKey(position),
      calls,
    );
  }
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
