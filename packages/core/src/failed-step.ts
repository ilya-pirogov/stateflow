/**
 * The failed step: the step that commits the failed states after a handler refused a step, or after a declared
 * transition failed. failPath plans it after a refused first or temp step; failEnd (transition-end.ts) after a
 * transition's work failed, timed out or was refused at its end. Both run it through runFailedStep, which runs it as a
 * step of step.ts with FAILURE folded in first (failureOutcomes).
 *
 * Its words, defined at the top of index.ts: a run, a plan, an answer, its failed state, a step, the failed step, a
 * round, a row, fold, an origin, a face, a declared transition, an accepted abort, a transitional variant. FAILURE is
 * in symbols.ts.
 */
import { abortFailedStepFace } from "./abort-plan";
import { disposeCarried } from "./disposal";
import { failedFaceOf, type Plan, prepareStep, type Step } from "./plan";
import type { OutcomeToFold } from "./reducers";
import { mergeResults, type Result, ResultKind, Verdict } from "./result";
import type { DispatchRun } from "./run";
import type { FailureData, StateInstance } from "./state";
import { type RefusedStep, runStep } from "./step";
import { FAILURE, FAILURE_ROW, FOLD_ROWS, VARIANT } from "./symbols";
import { instanceAt, originOf } from "./tree";
import { StateFlowError } from "./utils";

/**
 * Runs the failed step after `refusedStep`, a refused first or temp step, in the same entry:
 * - Every answer goes to the failed state its reducer declared. An answer with no failed state stays as it was.
 * - The failed step is the diff from the snapshot the reducers ran on to the failedFace (see plan.ts).
 * - In an abort's dispatch, it also ends at its failed state each aborted transition that the failedFace would leave in
 *   a transitional variant (see abortFailedStepFace in abort-plan.ts).
 * - It takes over what the refused step carried (see {@link runFailedStep}).
 * - In a transition's dispatch, the entry is marked failed when the failed step changes something.
 */
export function failPath(run: DispatchRun, plan: Plan, refusedStep: RefusedStep): Result {
  const failedFace = failedFaceOf(plan.committed, plan.reduction);
  // A dispatch that aborts nothing gets `failedFace` back unchanged. Besides the face, abortFailedStepFace says whether
  // it ended an aborted transition at its failed state. The abort, not the refusal, ended that transition, so
  // FAILURE's data then has the kind "aborted".
  const { face: failed, movedAbortedToFailed } = abortFailedStepFace(run.meta, plan.committed, failedFace, run.aborted);
  const step = prepareStep(run.meta, plan.committed, failed);
  if (plan.reduction.declared.length > 0 && step.changes.length > 0) {
    run.collector.setTransition("failed");
  }
  return runFailedStep(run, step, refusedStep, movedAbortedToFailed ? "aborted" : null);
}

/**
 * Runs `step` as the failed step after `refusedStep`: the step before it, which did not commit, or what ended the
 * transition. A failed step differs from every other step:
 * - It never stops at a refusal. Every moment runs, every outcome folds unless its row fails, and its refusals merge.
 * - It commits whatever its handlers answer, also when its rounds do not settle (see MAX_STEP_ROUNDS in step.ts).
 * - Its first fold starts with FAILURE (see {@link failureOutcomes}). FAILURE's data takes its kind from `failureKind`
 *   when the timeout or an accepted abort ended a transition, and from the refusal otherwise.
 * - It takes over what the refused step carried, and disposes the DisposableBoxes in it that its committed states do
 *   not hold, with its own. When it changes nothing, nothing commits and they are disposed at once.
 *
 * @returns The merge of the refusal with the failed step's own refusal, as an Error.
 */
export function runFailedStep(
  run: DispatchRun,
  step: Step,
  refusedStep: RefusedStep,
  failureKind: "timeout" | "aborted" | null,
): Result {
  const { refusal, outcomesToSweep, snapshotsToSweep } = refusedStep;
  if (step.changes.length === 0) {
    disposeCarried(run.meta, snapshotsToSweep, outcomesToSweep, step.from);
    return mergeResults([refusal]);
  }
  // What every row of a failure gets, one object for each of its two forms (see failureOutcomes), frozen, so no row
  // changes what the next one reads. The refusal's data is copied and frozen as a signal's payload is, so props that
  // keep it do not freeze the handler's object.
  const forFailureKey: FailureData = Object.freeze({
    kind: failureKind ?? (refusal.kind === ResultKind.Rejected ? "rejected" : "error"),
    // A refusal is a Rejected, which holds a message, or an Error, which holds an error. A Result gives null for what
    // it does not hold, and `?? undefined` turns a null error into undefined: `error` is always a key.
    reason: refusal.message ?? refusal.error?.message,
    error: refusal.error ?? undefined,
    ...(refusal.outcomeName === undefined ? {} : { outcome: refusal.outcomeName }),
    ...(refusal.data === undefined ? {} : { data: Object.freeze({ ...refusal.data }) }),
  });
  const forFailureRow: FailureData =
    refusal.handlerName === null ? forFailureKey : Object.freeze({ ...forFailureKey, handler: refusal.handlerName });
  const { refusal: ownRefusal } = runStep(run, step, {
    kind: "failed",
    failuresToFold: failureOutcomes(step, { forFailureRow, forFailureKey }),
    outcomesToSweep,
    snapshotsToSweep,
  });
  if (ownRefusal === null) {
    return mergeResults([refusal]);
  }
  // A failed step commits whatever its handlers answer, so their refusal cannot refuse it: a Rejected among them
  // becomes an Error of the result (SF029).
  const asError =
    ownRefusal.kind === ResultKind.Error
      ? ownRefusal
      : Verdict.error(new StateFlowError("SF029", ownRefusal.message ?? String(ownRefusal)));
  return mergeResults([refusal, asError]);
}

/**
 * FAILURE as an outcome to fold for each node whose variant has a row for it, its `failure` row or else its row keyed
 * FAILURE, and that the failed step `step` enters or replaces, in the order of the step's calls, updates before enters.
 * Every such node lies inside a failed state that a reducer declared.
 * - A `failure` row gets `forFailureRow`, which names the handler whose refusal failed the step: handlers that
 *   defineFlow declares may share an outcome name, so `outcome` alone does not tell whose it was.
 * - A row keyed FAILURE gets `forFailureKey`, without it: the outcome names of the handlers a variant's options declare
 *   are unique in a flow (SF014, SF097), so `outcome` tells the handler.
 */
function failureOutcomes(
  step: Step,
  { forFailureRow, forFailureKey }: { forFailureRow: FailureData; forFailureKey: FailureData },
): OutcomeToFold[] {
  // An update call's node was either replaced by a failed state or only rebuilt around one below it. A replaced node
  // has a new origin, and a rebuilt one keeps its origin (see originOf in tree.ts). An update call's node is there
  // before the step too, so `step.from` holds it.
  const replaced = step.update.filter(
    (call) => originOf(call.instance) !== originOf(instanceAt(step.from, call.path) as StateInstance),
  );
  return [...replaced, ...step.enter].flatMap((call) => {
    const variant = call.instance[VARIANT];
    const row = variant[FAILURE_ROW];
    if (row !== undefined) {
      return [{ call, name: FAILURE, data: forFailureRow, row }];
    }
    return FAILURE in variant[FOLD_ROWS] ? [{ call, name: FAILURE, data: forFailureKey }] : [];
  });
}
