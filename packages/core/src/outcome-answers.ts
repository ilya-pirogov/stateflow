/**
 * What other states answer to an outcome inside a step: after the outcomes with data fold into their own nodes, the
 * rows other states have for those outcomes run, and their answers compose into the step's snapshot (answerOutcomes).
 * The rules those answers keep, so that no state is decided twice in one step, are findAnswerError's. step.ts runs it
 * in each round, and transition-end.ts at a declared transition's end.
 *
 * Its words, defined at the top of index.ts: a step, a round, a row, an outcome, fold, an answer, its next, temp and
 * failed states, a declared transition, a declaring node, pending, an accepted abort, a face, to compose, to adopt,
 * an origin, a transitional and an asynchronous variant. FAILURE is in symbols.ts.
 */
import type { StateFlowMeta } from "./meta";
import { entering, findConflict, findFaceBoxError, replaces } from "./plan";
import {
  type Answer,
  type DeclaredAnswer,
  type FoldOutput,
  type OutcomeWithData,
  reduceOutcomeInStep,
} from "./reducers";
import { mergeResults, Result, Verdict } from "./result";
import type { FlowSnapshot, StateInstance } from "./state";
import { VARIANT } from "./symbols";
import {
  adopt,
  face,
  findAsynchronousEntry,
  findLostChange,
  findTransitional,
  heldAt,
  instanceAt,
  type Path,
  pathName,
  within,
} from "./tree";
import { StateFlowError } from "./utils";

/**
 * Lets the other states answer each outcome with data among `folded.taken`, the outcomes folded into the snapshot a
 * step prepared. Their rows run on `stepStart`. Their answers compose into `folded.snapshot`, on top of the answers to
 * the outcomes before it (see {@link answerOutcome}). FAILURE is no outcome: only the failed step's own nodes take it.
 * `declared` are the transitions whose temp states the step commits; none in any other step.
 * When no other state answered, it returns `folded.snapshot` itself.
 *
 * @returns The snapshot with the answers composed in, frozen, and the failure, null when none failed. The failure is
 *   the fold's, or that of the first outcome whose answers refuse or break a rule, or a DisposableBox rule the composed
 *   snapshot breaks (see {@link findFaceBoxError}). Without `stopsAtFailure` it is the merge of every failure, and the
 *   failed answers are left out.
 */
export function answerOutcomes(
  meta: StateFlowMeta,
  stepStart: FlowSnapshot,
  folded: FoldOutput,
  { stopsAtFailure, declared }: { stopsAtFailure: boolean; declared: readonly DeclaredAnswer[] },
): { snapshot: FlowSnapshot; failure: Result | null } {
  // A failed fold stops the step before any other state takes an outcome; an outcome whose fold failed, which a failed
  // step skipped at its node, is not among `taken` and reaches no other state.
  if (folded.failure !== null && stopsAtFailure) {
    return { snapshot: folded.snapshot, failure: folded.failure };
  }
  let answered = folded.snapshot;
  const failures = folded.failure === null ? [] : [folded.failure];
  // Other states take no FAILURE: it folds only into the failed step's own nodes. Its name is the one symbol among
  // the outcomes' names.
  for (const outcome of folded.taken.filter((taken): taken is OutcomeWithData => typeof taken.name === "string")) {
    const composed = answerOutcome(meta, stepStart, answered, outcome, declared);
    if (composed instanceof Result) {
      failures.push(composed);
      if (stopsAtFailure) {
        break;
      }
    } else {
      answered = composed;
    }
  }

  // Checked only where it can matter:
  // - in a step that stops at a failure: a failed step commits whatever happens;
  // - where nothing failed: a failure stops the step anyway;
  // - where something folded: otherwise the snapshot is the one the step prepared, which the plan checked, or which
  //   reachNext checks at a transition's end.
  const mustCheckBoxes = stopsAtFailure && failures.length === 0 && folded.taken.length > 0;
  const boxed = mustCheckBoxes ? findFaceBoxError(answered, "when the outcomes fold") : null;
  if (boxed !== null) {
    failures.push(boxed);
  }
  return { snapshot: answered, failure: failures.length > 0 ? mergeResults(failures) : null };
}

/**
 * `to` with the other states' answers to `outcome` (see reduceOutcomeInStep) composed in, as a signal's answers
 * compose into its face (see face). Each answer stands at its node and holds the answers below it. What it keeps of
 * its node's instance before the step is taken from `to`, so a change the step made below the node lands in it (see
 * adopt). The rows ran on `stepStart`.
 *
 * @returns `to` itself when no state took the outcome. The rows' refusal, or an Error when the answers break a rule
 *   (see {@link findConflict} and {@link findAnswerError}), so that none of them composes.
 */
function answerOutcome(
  meta: StateFlowMeta,
  stepStart: FlowSnapshot,
  to: FlowSnapshot,
  outcome: OutcomeWithData,
  declared: readonly DeclaredAnswer[],
): FlowSnapshot | Result {
  const reduction = reduceOutcomeInStep(meta.states, stepStart, outcome, meta.reducers, meta.byValue);
  if (reduction instanceof Result) {
    return reduction;
  }
  const broken = findConflict(reduction) ?? findAnswerError(meta, to, outcome, reduction.answers, declared);
  if (broken !== null) {
    return broken;
  }
  // Each answer's node stands in `to` as an instance of the origin it had before the step (findLostChange), so adopt
  // has it to take the step's changes below from.
  return reduction.answers.length === 0
    ? to
    : face(to, reduction.decided, (answer) =>
        adopt(answer.next, answer.before, instanceAt(to, answer.node.path) as StateInstance),
      );
}

/**
 * The rules another state's answers to `outcome` must keep, so that no state is decided twice in one step. `to` is the
 * snapshot as the step left it so far; `declared` are the transitions whose temp states the step commits.
 *
 * @returns An Error for the first answer that breaks a rule, checked in the order below; null when none does.
 */
function findAnswerError(
  meta: StateFlowMeta,
  to: FlowSnapshot,
  outcome: OutcomeWithData,
  answers: readonly Answer[],
  declared: readonly DeclaredAnswer[],
): Result | null {
  for (const answer of answers) {
    const { node, before, next } = answer;
    const where = `${pathName(node.path)}: the row ${outcome.name} of ${String(before[VARIANT])}`;
    // Refused: an answer for a node the step, or an earlier outcome's answer, changed already (SF030).
    const lost = findLostChange(next, before, instanceAt(to, node.path), node.path);
    if (lost !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF030",
          `${where} answered for ${pathName(lost)}, which this step changes already; two answers would decide one state`,
        ),
      );
    }
    // Refused: an answer for a node that a declared transition decides at its end, its next or failed state (SF031):
    // - in a temp step, a node that the end of a transition the step declares rebuilds (endRebuilds);
    // - in any step, the end of another transition included, the declaring node of a transition still pending.
    const declaring = declared.find((d) => endRebuilds(d, node.path, before));
    const pending = meta.pending.find((t) => replaces(answer, t.declared.node.path))?.declared;
    const decides = declaring ?? pending;
    if (decides !== undefined) {
      return Verdict.error(
        new StateFlowError(
          "SF031",
          `${where} answered for a node the transition of ${pathName(decides.node.path)} decides at its next or failed; two answers would decide one state`,
        ),
      );
    }
    // Refused while an accepted abort waits: an answer for a node one of its answers decides, which its step applies
    // when the wait ends (SF099).
    const aborting = meta.aborting?.answers.find((b) => replaces(answer, b.node.path) || replaces(b, node.path));
    if (aborting !== undefined) {
      return Verdict.error(
        new StateFlowError(
          "SF099",
          `${where} answered for a node the waiting abort decides at ${pathName(aborting.node.path)}; two answers would decide one state`,
        ),
      );
    }
    // Refused: an answer that leaves a node in a transitional variant, which commits only as a temp state (SF032).
    // What the answer keeps of `before` is not looked at: adopt puts the step's own version there.
    const skipKeptNodes = true;
    const left = findTransitional(before, next, node.path, skipKeptNodes);
    if (left !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF032",
          `${where} would leave ${pathName(left)} in a transitional variant, which commits only as the temp of a declared transition`,
        ),
      );
    }
    // Refused: an answer that enters an asynchronous variant, which only a declared transition's next state enters
    // (SF033).
    const entered = findAsynchronousEntry(before, next, node.path);
    if (entered !== null) {
      return Verdict.error(
        new StateFlowError(
          "SF033",
          `${where}: ${entering(entered)}, whose entry is asynchronous; declare a transition`,
        ),
      );
    }
  }
  return null;
}

/**
 * Whether an end of `declared`, its next state or its failed state, holds another instance at `path` than `before`,
 * the node there before the temp step. Such an end rebuilds the node and decides it. For example, `audio` declares
 * the temp state muting and the next state muted, which holds a new `audio.knob`: a row of `audio.knob` may not answer
 * in the temp step.
 *
 * It differs from replaces (plan.ts) in two ways. It looks from the declaring node down to the answering node, where
 * replaces looks from the answering node down. And it leaves the temp state out, which this temp step commits itself:
 * only the ends decide the node later.
 */
function endRebuilds(declared: DeclaredAnswer, path: Path, before: StateInstance): boolean {
  if (!within(path, declared.node.path)) {
    return false;
  }
  const below = path.positions.slice(declared.node.path.positions.length);
  return [declared.next, declared.failed].some((end) => heldAt(end, below) !== before);
}
