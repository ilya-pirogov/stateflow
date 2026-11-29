/**
 * What a dispatch decides, prepared without touching the world: the plan of its reducers' answers and its checks
 * (prepareDispatch), the step between two snapshots (prepareStep), and the faces of a failed step and of a declared
 * transition's end. Nothing here runs a handler or commits: flow.ts, background.ts and abort.ts plan a dispatch with
 * it, and step.ts and transition.ts prepare and check their steps with it.
 *
 * The four snapshots a dispatch is planned with, for a signal whose reducer answers `audio` with muted, temp muting and
 * failed broken, while `video`'s reducer does not answer (a Plan keeps the first; its first step goes to the third):
 * - committed: the states as they stand before the signal, `{ audio: unmuted, video: playing }`.
 * - nextFace: every answer at its next, `{ audio: muted, video: playing }`.
 * - tempFace: every declaring node at its temp and every other answer at its next, `{ audio: muting, video: playing }`;
 *   the nextFace itself when no answer declares a transition.
 * - failedFace: every answer at its failed, or as it was when it names none, `{ audio: broken, video: playing }`: what
 *   the failed step commits when a handler refuses the first step (see failPath in step.ts).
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
  /** The snapshot the step prepared, frozen, which its handlers' arguments are built from. It commits with the
   * outcomes with data its update and enter handlers answer folded in, and the other states' answers to them (see
   * runStep in step.ts). */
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

/** What the reducers of a dispatch decided, prepared without touching the world: the `committed` snapshot they ran on,
 * their reduction, and the first step, to the tempFace. prepareDispatch builds it, and completeAbort (abort.ts) again
 * on what committed during an abort's wait. */
export type Plan = { committed: FlowSnapshot; reduction: Reduction; first: Step };

/**
 * Plans what `reduction`, the reducers' answers to a signal on `committed` (see reduce in reducers.ts), decided: the
 * first step, to the tempFace, with the calls the reducers asked for. `aborted` are the transitions an abort's dispatch
 * aborts, none for any other dispatch (see answeredBy in abort.ts).
 *
 * @returns The reducers' refusal or Ignored; an Error when the answers break a rule of the plan, checked in this order
 *   so that nothing commits: two answers decide one node (see {@link findConflict}), a node is left in a transitional
 *   variant (the checks below), a step enters an asynchronous variant or breaks a DisposableBox rule (see
 *   {@link findStepError}); otherwise the plan.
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
  // A transitional variant commits only as the temp of a declared transition, so no node may stay in one at any depth
  // of the nextFace, once the transitions an abort leaves pending have reached their next, as their ends will put it.
  // An abort's dispatch runs on a snapshot that holds their temps, and its reducers must leave those of the transitions
  // it aborts. The tempFace needs no check of its own: outside the declaring nodes' subtrees it holds the variants the
  // nextFace holds, and inside them a temp may hold transitional variants.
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
  // Nor may one stand in a failed as it composes with the failed of the answers below it: each one's failed, or its
  // node before the signal when it declares none.
  for (const answer of reduction.answers) {
    const failed = answer.failed;
    if (failed === undefined) {
      continue;
    }
    const composed = compose(answer.node, (b) => (b === answer ? failed : (b.failed ?? b.before)), answer.before);
    const found = findTransitional(answer.before, composed, answer.node.path);
    if (found !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF022",
          `${pathName(answer.node.path)}: its failed ${String(failed)} would leave ${pathName(found)} in a transitional variant`,
        ),
      );
    }
  }
  return findStepError(meta, reduction, first, aborted) ?? { committed, reduction, first };
}

/** The transitions pending on `meta`'s target that a dispatch aborting `aborted` leaves pending: every other one. */
function keptBy(meta: StateFlowMeta, aborted: readonly Transition[]): Transition[] {
  return meta.pending.filter((t) => !aborted.includes(t));
}

/**
 * Whether `answer` replaces or removes the node at `path`, its own node or one below it: its next, its temp or its
 * failed holds there another instance than its node before the signal held, the one its reducer saw.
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

/** `snapshot` with the node of each transition of `kept` at its next, as its end puts it there (see endFace). */
function reachedNext(snapshot: FlowSnapshot, kept: readonly Transition[]): FlowSnapshot {
  return kept.reduce((reached, t) => endFace(reached, t.declared, t.declared.next), snapshot);
}

/**
 * The plan's conflict check: an Error when a reducer's answer replaced or removed a node below it whose own reducer
 * answered too, so two reducers would decide one state; null when there is none. An answer's next, temp and failed
 * must each hold every answered node below it (see {@link findLostAnswer}).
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
 * The plan's step checks: an Error when a step of the plan enters an asynchronous variant, or a face it may commit
 * breaks one of the DisposableBox rules (see {@link findBoxError}); null when none does.
 *
 * No step may make a node enter an asynchronous variant except the end of a declared transition into it, whose work is
 * that variant's transition handlers. The variant's mark decides, whatever handlers are set. Every other step is
 * synchronous, so none of these may enter one:
 * - `first`: to the tempFace (the nextFace without a transition);
 * - the failed step after a refused `first`, which runs when an answer declared a failed: to the failedFace, where
 *   each answer holds its failed, or else its instance before the signal, as one without failed stays;
 * - each declared transition's failed end, from the tempFace to its failed.
 *
 * The DisposableBox rules check the faces the plan may commit, the failed step's as failPath in step.ts builds it
 * (see {@link failedStepFace}); `aborted` are the transitions an abort's dispatch aborts.
 */
function findStepError(
  meta: StateFlowMeta,
  reduction: Reduction,
  first: Step,
  aborted: readonly Transition[],
): Result | null {
  const entered = findAsynchronousEntryIn(first.from, first.to);
  if (entered !== null) {
    return Verdict.error(
      new StateFlowError("SF024", `${entering(entered)}, whose entry is asynchronous; declare a transition`),
    );
  }

  const { declared } = reduction;

  // Each failed step's start and the face it goes to, with its name in an Error. Without a failed declared, the failed
  // face holds the committed instances, which it does not enter anew, so it is not built.
  const followed: Array<[FlowSnapshot, FlowSnapshot, string]> = [];

  // For the DisposableBox checks: the faces the plan may commit before the declared transitions' ends, and the faces
  // of those ends, two per transition, each with its name in an Error.
  const faces: Array<[FlowSnapshot, string]> = [[first.to, declared.length === 0 ? "in next" : "in temp"]];
  const ends: Array<[FlowSnapshot, string]> = [];

  if (reduction.answers.some((answer) => answer.failed !== undefined)) {
    const failedFace = face(first.from, reduction.decided, (answer) => answer.failed ?? answer.before);
    followed.push([first.from, failedFace, "in the failed step"]);

    // An abort's failed step also ends the transitions it aborts in their failed, where the failedFace would leave
    // their temps (see failPath in step.ts), so that is the face it may commit.
    faces.push([failedStepFace(meta, first.from, failedFace, aborted).face, "in the failed step"]);
  }

  // The ends and the failed ends start from the committed temp, which is not made yet, so their faces are planned here
  // from the tempFace, each end alone. For the entry rule that is exact: a fold changes no variant, another state's
  // answer to an outcome with data commits in the temp step only where both ends keep the node (see endsHold in
  // step.ts), and an end changes only its own declaring node.
  const temp = first.to;
  for (const answer of declared) {
    const failedEnd = endFace(temp, answer, answer.failed);
    followed.push([temp, failedEnd, "at the failed end of the transition"]);
    ends.push(
      [endFace(temp, answer, answer.next), "at the end of the transition"],
      [failedEnd, "at the failed end of the transition"],
    );
  }

  for (const [from, failed, where] of followed) {
    const asynchronous = findAsynchronousEntryIn(from, failed);
    if (asynchronous !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF025",
          `${entering(asynchronous)}, whose entry is asynchronous, ${where}; declare a transition`,
        ),
      );
    }
  }

  // Skipped while no DisposableBox was made: no face can hold one then.
  return madeDisposableBoxes === 0 ? null : findBoxError(first, faces, ends);
}

/**
 * The plan's DisposableBox checks (see DisposableBox): an Error when a face of `faces`, those the plan may commit
 * before a declared transition's ends, or of `ends`, the faces of those ends, breaks a rule of one face (see
 * {@link findFaceBoxError}); or when an end holds a box that the committed states (`first.from`) hold and the temp
 * (`first.to`) does not, since the temp's commit disposes it. Each face comes with its name in an Error. Null when none
 * does.
 */
function findBoxError(
  first: Step,
  faces: ReadonlyArray<[FlowSnapshot, string]>,
  ends: ReadonlyArray<[FlowSnapshot, string]>,
): Result | null {
  for (const [face, where] of [...faces, ...ends]) {
    const found = findFaceBoxError(face, where);
    if (found !== null) {
      return found;
    }
  }

  // Only a declared transition has ends. Its temp commits before them and disposes what it drops of the committed
  // states, so neither end may hold that again.
  if (ends.length === 0) {
    return null;
  }

  const temp = new Set(placesIn(first.to).map((place) => place.box.deref()));
  const committed = new Map(placesIn(first.from).map((place) => [place.box.deref(), place]));
  for (const [end, where] of ends) {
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
 * The DisposableBox rules of one face (see DisposableBox): an Error, which names the places and has `where` name the
 * face, when `face` holds one box in two places or a box the engine disposed already; null when it holds neither. Two
 * boxes are one by Box.equals, so the places are keyed by the boxed value.
 */
export function findFaceBoxError(face: FlowSnapshot, where: string): Result | null {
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
 * The face the failed step of a dispatch on `committed` commits: `failedFace`, with each transition of `aborted`, those
 * an abort's dispatch aborts, that it would leave in a transitional variant at its failed; and `endsAborted`, whether
 * there was one, which makes the step's FAILURE cause "aborted". `failedFace` itself for any other dispatch.
 */
export function failedStepFace(
  meta: StateFlowMeta,
  committed: FlowSnapshot,
  failedFace: FlowSnapshot,
  aborted: readonly Transition[],
): { face: FlowSnapshot; endsAborted: boolean } {
  // An abort's dispatch runs on a snapshot that holds the temps of the transitions it aborts. A node without failed
  // keeps its temp, and a transitional variant commits only as a temp, so such a transition ends in its failed here.
  // The transitions the abort leaves pending keep their temps, so each aborted node is looked at once those have
  // reached their next. Placed on this face, that failed enters no asynchronous variant: what it shares with its temp
  // comes from this face, which this dispatch's plan checked, and its own plan checked the rest against that temp,
  // which `committed` holds as it committed (a fold changes no variant, and another state's answer in that temp step
  // stands only where the failed keeps the node, see endsHold in step.ts).
  const atNexts = reachedNext(failedFace, keptBy(meta, aborted));
  let stepFace = failedFace;
  let endsAborted = false;
  for (const { declared } of aborted) {
    const { path } = declared.node;
    if (findTransitional(instanceAt(committed, path), instanceAt(atNexts, path) as StateInstance, path) !== null) {
      stepFace = endFace(stepFace, declared, declared.failed);
      endsAborted = true;
    }
  }
  return { face: stepFace, endsAborted };
}

/**
 * The step from `from` to `to`, a frozen snapshot, prepared without touching the world: each state's tree is
 * diffed node by node (see {@link diffNode}). Inside each tree, exits run children first and later siblings
 * first, and updates and enters parents first; the states take their turns in the flow's order.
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
 * The calls the answers of `reduction` ask for (see StateResult.call), in the order the reducers answered, each on its
 * node as its reducer saw it: the call moment of the first step of their signal.
 */
export function askedCalls(reduction: Reduction): AskedHandlerCall[] {
  // `key` is read only by argument builders, which a call has none of.
  return reduction.answers.flatMap(({ node: { path }, before, call }) =>
    call === undefined ? [] : [{ path, name: pathName(path), instance: before, key: undefined, asked: call }],
  );
}

/**
 * `end`, an answer of `declared`'s reducer (its next, or a failed), as the end puts it at the declaring node of `from`
 * (see {@link adopt}): the reducer built `end` beside temp, from the same instance, and temp stands in `from` as it
 * committed, with the answers below it and the outcomes with data folded into them, and the ends of the transitions
 * below it that ended since.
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
