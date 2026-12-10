/**
 * The shapes the walk's modules share: what a walk drives (WalkSubject), the moves a step takes and what a step
 * observes (Observed). With them here, walk.ts, reach.ts and held-calls.ts import each other's functions one way:
 * walk.ts from reach.ts, both from held-calls.ts. Types are imported both ways: Observed holds held-calls.ts' WalkCall.
 * - a move: one of the subject's actions, a fact the walk sends with its sample, or an answer to a held call;
 * - a held call: see held-calls.ts.
 */
import type { listStates, Signal } from "@state-flow/core";
import type { Build } from "./clock";
import type { WalkCall } from "./held-calls";

/**
 * One thing that can happen to the object:
 * - a call of its public methods;
 * - a fact the world states, which returns the signal that states it, or null where it does not apply (a step that
 *   then does nothing).
 *
 * A fact marked `stale` is one the object must not take at all, as the answer to a request it gave up. `stale?: never`
 * keeps the mark off a call.
 */
export type WalkAction<T> =
  | { call(object: T): unknown; stale?: never }
  | { fact(object: T): Signal | null; stale?: boolean };

/** An outcome of a handler as listStates lists it. */
type DeclaredOutcome = ReturnType<
  typeof listStates
>[number]["variants"][number]["handlers"][number]["outcomes"][number];

/** An outcome the walk answers a waiting handler with, as listStates lists it: its kind, whether its declaration
 * carries a row, a timedOut's deadline and a threw's mark. Also the walk's own entry for a transition's deadline (see
 * deadline in walk.ts), which is no declared outcome, so it has no kind and no row. The walk reads whether `timeoutMs`
 * or `threw` is there, and from `kind` and `row` whether the outcome carries data (see carriesData in held-calls.ts). */
export type ListedOutcome = { name: string; timeoutMs?: number } & Partial<
  Pick<DeclaredOutcome, "kind" | "row" | "threw">
>;

/** A move that answers the held call whose key is `answers` (see heldCallKey) with `outcome`. */
export type Answer = { answers: string; outcome: ListedOutcome };

/** What a step can take: one of the subject's actions, a fact's action the walk makes, or an answer to a held call. */
export type Move<T> = WalkAction<T> | Answer;

/**
 * The payloads the walk sends and answers with, by name; undefined for one that carries nothing:
 * - one per fact that a variant of the definitions has a row for;
 * - one per outcome of a transition handler;
 * - one per outcome of a background handler that its own variant or another state has a row for.
 *
 * One sample per outcome name: the walk gives it to each outcome of that name it answers that carries data (see
 * carriesData in held-calls.ts), and answers the others with none. Handlers that declare one name with different data
 * share its sample, so it must fit each of them.
 *
 * None is needed for a fact an action is named after, a timedOut or a threw: the walk moves the clock to a timedOut
 * and fails the held call of a threw. The walk refuses to start while one is missing. It checks them before its first build, so it cannot tell which handlers the
 * build's dummies script: their outcomes need samples too. A fact the definitions declare (defineFact) needs no
 * action: the walk sends it with its sample.
 */
export interface WalkSamples {
  readonly facts: Readonly<Record<string, object | undefined>>;
  readonly outcomes: Readonly<Record<string, object | undefined>>;
}

/**
 * An action under way in a step: its name, whether it ended, whether it threw nothing except a refusal, and, for a
 * fact, whether its last send committed.
 */
export interface Begun {
  name: string;
  ended: boolean;
  threwOnlyRefusals: boolean;
  lastSendCommitted: boolean;
}

/** What a step saw once it took its moves (see run, reach.ts). */
export interface Observed<T> {
  object: T;
  begun: Begun[];
  /** The calls the walk holds that no move and no abort has answered yet (see holdCall, held-calls.ts). */
  open: WalkCall[];
  /**
   * Whether a step of the object ended in an Error of the engine's or a row's own (see firstFailure's "no engine
   * Error", walk.ts).
   */
  failed: boolean;
}

/** What the walk drives. */
export interface WalkSubject<T extends object> {
  /** A new object on the flow config given (see Build). The first object gets no start states, so every state starts
   * as usual. */
  build: Build<T>;
  /** Every definition the flow holds, as listStates takes them: the walk takes the facts and outcomes it moves by from
   * them. */
  definitions: Parameters<typeof listStates>[0];
  /**
   * The actions, by name; a path names actions by them. The rules they follow:
   * - a fact is what holds in the world, which the world may say again. Sent again, it must commit nothing: a commit,
   *   of an equal instance too, calls the variant's handlers again;
   * - a signal whose row commits each time it is sent (a tick, a progress, a removal that builds a new collection) is
   *   no fact: send it from a call;
   * - a row that answers a repeated fact with equal props commits too, unless the flow counts an equal answer as no
   *   change (FlowConfig.equalAnswers "value"). The builder passes the setting the flow ships with: one added for the
   *   walk alone hides the commits its users get;
   * - a throw from a call's own code counts as the object's;
   * - an action whose world answers later sets a timer on the flow's timers and never moves the clock itself, or its
   *   step may be checked before it ended;
   * - an action named after a declared fact is that fact's move: the walk makes no move of its own for the fact and
   *   needs no sample of it.
   */
  actions: Record<string, WalkAction<T>>;
  /** Needed once the definitions declare a fact or an outcome the walk moves by. */
  samples?: WalkSamples;
  /** By name; each holds on a state when it returns true. */
  invariants: Record<string, (object: T) => boolean>;
  /** How far a step advances the clock, in ms, after each move it takes: the bound of a world that stays silent. */
  stepTime: number;
}
