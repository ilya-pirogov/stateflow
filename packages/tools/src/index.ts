/**
 * The tools of @state-flow/core: stand-ins for a product's handlers, checks that drive or read a product, and reports.
 *
 * The words the comments of these modules build on:
 * - world: what a product's handlers talk to and its facts report, a browser or a server; a test has none.
 * - stand-in: what the engine runs in place of every declared handler's implementation on one target while
 *   replaceHandlers keeps it in force (stand-ins.ts holds the tools' own); of a world object, what a DisposableBox
 *   holds in its place (standInBox, the walk's inertStates).
 * - dummy: the stand-in for one declared handler that dummies() sets: it records each call and answers as a test
 *   scripts it.
 * - telling: one time something is told to a tap (a dispatch, a step's end) or to a target (a fact the walk sends).
 * - held call: a background handler's call that a tool's stand-in leaves open, to answer it from a move of the walk or
 *   a step of a record (HeldCall).
 * - at rest: a target with no action running, no call open and no transition pending.
 * The engine's words (target, node, step, row, fold, moment) are defined at the top of the core's src/outcomes.ts.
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
export { type WalkSamples, type WalkSubject, walk, walkPath } from "./walk";
