/**
 * The tools of @state-flow/core: stand-ins for a product's handlers, checks that drive or read a product, and reports.
 *
 * The words the comments of these modules build on:
 * - world: what a product's handlers talk to and its facts report, a browser or a server; a test has none.
 * - stand-in: what the engine runs in place of every declared handler's implementation on one target while
 *   replaceHandlers keeps it in force (stand-ins.ts holds the tools' own).
 * - dummy: the stand-in for one declared handler that dummies() sets: it records each call and answers as a test
 *   scripts it.
 * - fake value: what a DisposableBox holds in place of a world object a test does not have (standInBox, replay).
 * - telling: one time something is told to a tap (a dispatch, a step's end).
 * - held call: a transition or a background handler's call that the walk holds open, to answer it from a move, or a
 *   background handler's that replay holds, to answer it from a step of a record (held-calls.ts, HeldCall).
 * - at rest: a target with no action running, no call open and no transition pending.
 * The engine's words (target, node, row, fold, moment, step and the engine's own) are defined at the top of the core's
 * src/index.ts.
 */
export { checkAbort } from "./abort";
export { checkOutcomes } from "./check-outcomes";
export { type Build, TestClock } from "./clock";
export { coverageGate, startCoverage } from "./coverage";
export { drawStates } from "./draw-states";
export { dryRun } from "./dry-run";
export { type Dummies, dummies, standInBox } from "./dummies";
export { handlersOff } from "./handlers-off";
export { printStates, printValue } from "./print";
export { checkPurity } from "./purity";
export { recordEvents, recordSessions } from "./recorder";
export { parsePrint, replay } from "./replay";
export { flowReport, reportChanges } from "./report";
export { signalTable, signalTableMarkdown } from "./signal-table";
export { walk, walkPath } from "./walk";
export type { WalkSamples, WalkSubject } from "./walk-types";
