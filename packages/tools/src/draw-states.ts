/**
 * The state diagram: what the definitions are made of, from listStates, and where each row moves its node, from the
 * row's code.
 *
 * - a row: what defineFlow gives a variant for one signal, fact or outcome, a function of its rows object;
 * - a role: where in a StateResult call a variant's factory is called, which says what the arrow it gives means;
 * - the walk (walk-calls.ts, walkCalls): how a row's code and the code it calls are read.
 *
 * The file is in three parts, in this order, and drawStates at its end runs them:
 * 1. finding the rows: the code of each row of the program's defineFlow calls (collectRows);
 * 2. reading one row's roles: the variants its code builds, each with its role (readRow);
 * 3. drawing the diagram: the arrows each row draws (drawRow) and the diagram's text (diagramText).
 *
 * The four kinds of arrow a row draws:
 * - an entry: into a variant of another state, from `[*]` inside it (entryArrow);
 * - an end: of a transition, from its temporary variant to its next or its failed end (endArrows);
 * - a move: from the row's variant to another of its own state (moveArrow);
 * - a stay: from the row's variant to itself, when the row may leave its node in place (stayArrow, staysInPlace).
 * A row the diagram cannot read is drawn to a state `<state>?` (drawRow). The arrows from a variant to itself, of
 * every kind and every row, are drawn as one arrow that lists their labels (drawArrow).
 */
import { listStates } from "@state-flow/core";
import ts from "typescript";
import { callsOf, compile, engineFolderOf, type Program, placeOf } from "./program";
import { rowsByHandler } from "./report";
import { walkCalls } from "./walk-calls";

// 1. Finding the rows

/**
 * The groups of the diagram's rows. `outcomes` holds the rows of outcomes, written under `handlers` and `takes` (see
 * rowKey).
 */
type Group = "signals" | "facts" | "outcomes";

/**
 * A row as the diagram looks it up: `<state>.<variant> <group> <row>`. A row of the group `outcomes` is named
 * `<handler id>:<outcome>`, since two handlers' outcomes may share a name.
 */
function rowKey(variantId: string, group: Group, row: string): string {
  return `${variantId} ${group} ${row}`;
}

/**
 * A row's code:
 * - `start`: the function its reading starts from, as the row's declaration gives it. Undefined for a row the diagram
 *   cannot read: one with no declaration, a property of a mapped type such as Record's, or one whose return type is
 *   any or unknown, which says nothing of what it answers;
 * - what its return type says it may answer: props, an instance, a call (`StateResult.call`).
 */
interface RowCode {
  start: ts.Node | undefined;
  mayBeProps: boolean;
  mayBeInstance: boolean;
  mayCall: boolean;
}

/** The program a diagram is read from. */
interface Source extends Program {
  /** The program's defineFlow calls, in the order they are written: calls of the engine's. */
  readonly flows: readonly ts.CallExpression[];
  /** The code of each row of those calls, by its key (see collectRows). */
  readonly rows: ReadonlyMap<string, RowCode | undefined>;
}

/**
 * Whether `type` is a state instance's: it has the engine's `[VARIANT]` member (StateInstance, state.ts), recognized by
 * the key's name as the engine's declaration writes it.
 */
function isInstance(type: ts.Type): boolean {
  return type.getProperties().some(({ valueDeclaration }) => {
    const name = ts.getNameOfDeclaration(valueDeclaration);
    return name !== undefined && ts.isComputedPropertyName(name) && name.expression.getText() === "VARIANT";
  });
}

/** Whether `type` is a StateResult's, recognized by the engine's name of the class. */
function isStateResult(type: ts.Type): boolean {
  return type.getSymbol()?.name === "StateResult";
}

/**
 * What a row whose return type is `returned` may answer, by the types that type may be:
 * - an instance (see isInstance);
 * - props: any other object type, an intersection of them included;
 * - a call: a StateResult whose type argument, `TCall` of `StateResult<TCall>` (result.ts), is not never.
 */
function answersOf(
  returned: ts.Type,
  checker: ts.TypeChecker,
): Pick<RowCode, "mayBeProps" | "mayBeInstance" | "mayCall"> {
  const types = returned.isUnion() ? returned.types : [returned];
  const isObject = (type: ts.Type) => (type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) !== 0;
  return {
    mayBeProps: types.some((type) => isObject(type) && !isStateResult(type) && !isInstance(type)),
    mayBeInstance: types.some(isInstance),
    mayCall: types.some(
      (type) =>
        isStateResult(type) &&
        // A cast: StateResult has one type argument.
        ((checker.getTypeArguments(type as ts.TypeReference)[0] as ts.Type).flags & ts.TypeFlags.Never) === 0,
    ),
  };
}

/**
 * Whether `declaration`, the one a call resolves to, is defineFlow's, recognized by the engine's name of the function.
 */
function definesFlow(declaration: ts.Declaration): boolean {
  return ts.isFunctionDeclaration(declaration) && declaration.name?.text === "defineFlow";
}

/** The place of `TName`, the state's name, among the type arguments of StateDefinition and StateVariant (state.ts). */
const stateNameAt = 3;
/** The place of `TVariant`, the variant's name, among the type arguments of StateVariant (state.ts). */
const variantNameAt = 4;

/**
 * The state's and the variant's names of a variant's type, recognized by the engine's name of the type, StateVariant;
 * undefined for any other type, and for a variant typed as the bare StateVariant, which names neither.
 */
function variantNamesOf(type: ts.Type): [state: string, variant: string] | undefined {
  if (type.aliasSymbol?.name !== "StateVariant") {
    return undefined;
  }
  const state = type.aliasTypeArguments?.[stateNameAt];
  const variant = type.aliasTypeArguments?.[variantNameAt];
  return state?.isStringLiteral() && variant?.isStringLiteral() ? [state.value, variant.value] : undefined;
}

/**
 * Where the reading of a row declared by `declared` starts. A row is declared where its rows object is written, in
 * the call or elsewhere: `play: (s) => ...` is read from its value, `{ play }` and `play(s) { ... }` from the
 * declaration itself.
 */
function startOf(declared: ts.Declaration | undefined): ts.Node | undefined {
  return declared !== undefined && ts.isPropertyAssignment(declared) ? declared.initializer : declared;
}

/**
 * The code of a row whose function has the type `row`, read from `start` (see RowCode). A row may be undefined, which
 * defineFlow takes as no row: its type has no call signature, and it answers nothing.
 */
function codeOf(start: ts.Node | undefined, row: ts.Type, checker: ts.TypeChecker): RowCode {
  const [signature] = row.getCallSignatures();
  const returned = signature === undefined ? checker.getUnknownType() : checker.getReturnTypeOfSignature(signature);
  const saysNothing = (returned.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;
  return { start: saysNothing ? undefined : start, ...answersOf(returned, checker) };
}

/** The code of each row of `group`, an object of rows by name, by its name, each declared as startOf says. */
function rowsByName(group: ts.Type, checker: ts.TypeChecker): Array<[string, RowCode]> {
  return checker
    .getPropertiesOfType(group)
    .map((row) => [row.name, codeOf(startOf(row.valueDeclaration), checker.getTypeOfSymbol(row), checker)]);
}

/**
 * The function that the outcome declared by `declared` carries as its row, `ok().row(fn)`: the argument of its
 * `.row` call, written in place under `outcomes` of a handler. Undefined for an outcome declared bare, or by a name or
 * a call written elsewhere, which the diagram does not follow: such a row is drawn as not read (see drawRow).
 */
function rowArgumentOf(declared: ts.Declaration | undefined): ts.Expression | undefined {
  const value = declared !== undefined && ts.isPropertyAssignment(declared) ? declared.initializer : undefined;
  const callsRow =
    value !== undefined &&
    ts.isCallExpression(value) &&
    ts.isPropertyAccessExpression(value.expression) &&
    value.expression.name.text === "row";
  return callsRow ? value.arguments[0] : undefined;
}

/**
 * The rows of a variant's own handlers, `handlers` of its rows object, each named `<handler id>:<outcome>`: one per
 * outcome whose declaration carries its row (see rowArgumentOf). `variantId` is `<state>.<variant>`, and defineFlow
 * gives each handler it declares the id `<state>.<variant>.<handler>`.
 */
function ownOutcomeRows(handlers: ts.Type, variantId: string, checker: ts.TypeChecker): Array<[string, RowCode]> {
  return checker.getPropertiesOfType(handlers).flatMap((handler) => {
    // A cast: every handler under `handlers` has its `outcomes` (HandlerSpec, outcomes.ts).
    const outcomes = checker.getPropertyOfType(checker.getTypeOfSymbol(handler), "outcomes") as ts.Symbol;
    return checker
      .getPropertiesOfType(checker.getTypeOfSymbol(outcomes))
      .flatMap((outcome): Array<[string, RowCode]> => {
        const row = rowArgumentOf(outcome.valueDeclaration);
        return row === undefined
          ? []
          : [[`${variantId}.${handler.name}:${outcome.name}`, codeOf(row, checker.getTypeAtLocation(row), checker)]];
      });
  });
}

/**
 * The rows of `takes` of a rows object, whose type is `takes`, each named `<handler id>:<outcome>`: one per handler
 * an entry's `from` returns and row of its `rows`. The ids are read from the type `from` returns, a tuple of the refs
 * of the handlers, each a `HandlerRef<Id, S>` whose `Id` is a string literal.
 */
function takenRows(takes: ts.Type, checker: ts.TypeChecker): Array<[string, RowCode]> {
  // Casts: defineFlow types `takes` as a tuple of entries, and each entry's `from` as returning a tuple of refs (Takes
  // and RefsInPlaceOrAsConst in rows.ts); a tuple's type arguments are its elements.
  return checker.getTypeArguments(takes as ts.TypeReference).flatMap((entry) => {
    const from = checker.getTypeOfSymbol(checker.getPropertyOfType(entry, "from") as ts.Symbol);
    const refs = checker.getReturnTypeOfSignature(from.getCallSignatures()[0] as ts.Signature) as ts.TypeReference;
    const rows = rowsByName(checker.getTypeOfSymbol(checker.getPropertyOfType(entry, "rows") as ts.Symbol), checker);
    return checker.getTypeArguments(refs).flatMap((ref) => {
      // `Id`, the first type argument of the engine's `HandlerRef<Id, S>` (outcomes.ts).
      const id = (checker.getTypeArguments(ref as ts.TypeReference)[0] as ts.StringLiteralType).value;
      return rows.map(([outcome, code]): [string, RowCode] => [`${id}:${outcome}`, code]);
    });
  });
}

/**
 * Each row of the rows object of the defineFlow call `call`, by its key (see rowKey), with its code: the rows of
 * `signals` and `facts` by their names, and those of `handlers` and `takes` by `<handler id>:<outcome>`.
 */
function rowsOf(call: ts.CallExpression, checker: ts.TypeChecker): Array<[string, RowCode]> {
  // A variant written as a spread argument, `defineFlow(...flow)`, is not shown apart from the rows, and one typed as
  // the bare StateVariant names no variant: such a call gives no row, so its variant's rows are drawn as not read.
  // Casts: a defineFlow call that compiles has a first argument, and when that is not a spread, a second; rows given
  // as a spread, `defineFlow(variant, ...rows)`, are typed as the spread's element.
  const first = call.arguments[0] as ts.Expression;
  const names = ts.isSpreadElement(first) ? undefined : variantNamesOf(checker.getTypeAtLocation(first));
  if (names === undefined) {
    return [];
  }
  const [state, variant] = names;
  const variantId = `${state}.${variant}`;
  const rows = checker.getTypeAtLocation(call.arguments[1] as ts.Expression);
  const groupOf = (name: string) => {
    const group = checker.getPropertyOfType(rows, name);
    return group === undefined ? undefined : checker.getTypeOfSymbol(group);
  };
  const named = (["signals", "facts"] as const).flatMap((group) => {
    const rowsOfGroup = groupOf(group);
    return (rowsOfGroup === undefined ? [] : rowsByName(rowsOfGroup, checker)).map(([row, code]): [string, RowCode] => [
      rowKey(variantId, group, row),
      code,
    ]);
  });
  const handlers = groupOf("handlers");
  const takes = groupOf("takes");
  const byHandler = [
    ...(handlers === undefined ? [] : ownOutcomeRows(handlers, variantId, checker)),
    ...(takes === undefined ? [] : takenRows(takes, checker)),
  ].map(([row, code]): [string, RowCode] => [rowKey(variantId, "outcomes", row), code]);
  return [...named, ...byHandler];
}

/**
 * The code of every row of `flows`, by its key (see rowKey). A key that a second defineFlow call gives maps to
 * undefined: its rows belong to another definition of the state's name, and may differ.
 */
function collectRows(flows: readonly ts.CallExpression[], checker: ts.TypeChecker): Map<string, RowCode | undefined> {
  const rows = new Map<string, RowCode | undefined>();
  for (const [key, row] of flows.flatMap((call) => rowsOf(call, checker))) {
    rows.set(key, rows.has(key) ? undefined : row);
  }
  return rows;
}

// 2. Reading one row's roles

/**
 * Where a call of a variant's factory stands in its row:
 * - `next`, `temp`, `failed`: an argument of `StateResult.transition(next, temp, failed)`. The next and the failed
 *   state are its ends, drawn from its temporary variant;
 * - `okFailed`: the argument `failed` of `StateResult.ok(next, failed)`, a failed end drawn from the row's variant;
 * - `move`: anywhere else.
 */
type Role = "move" | "next" | "temp" | "failed" | "okFailed";

/** The roles of the arguments of StateResult's methods, by method, in the order of its parameters. */
const argumentRoles: Readonly<Record<string, readonly Role[]>> = {
  transition: ["next", "temp", "failed"],
  ok: ["move", "okFailed"],
};

/** A variant a row's code builds, its role there, and the StateResult call whose argument it stands in, if any. */
interface Built {
  state: string;
  variant: string;
  role: Role;
  at?: ts.CallExpression;
}

/**
 * The state's name of a definition's type, recognized by the engine's name of the type, StateDefinition; undefined for
 * any other type, and for a definition typed as the bare StateDefinition, which names no state.
 */
function stateNameOfDefinition(type: ts.Type): string | undefined {
  const state = type.aliasSymbol?.name === "StateDefinition" ? type.aliasTypeArguments?.[stateNameAt] : undefined;
  return state?.isStringLiteral() ? state.value : undefined;
}

/**
 * What a callee may be: each branch of a conditional, `(c ? a : b)(x)`, at any depth, else the callee itself. Each
 * branch is read on its own, since TypeScript reduces the conditional's type to one variant's when the variants' types
 * are alike.
 */
function calleesOf(callee: ts.Expression): ts.Expression[] {
  if (ts.isParenthesizedExpression(callee)) {
    return calleesOf(callee.expression);
  }
  return ts.isConditionalExpression(callee)
    ? [...calleesOf(callee.whenTrue), ...calleesOf(callee.whenFalse)]
    : [callee];
}

/** The name of the StateResult method `call` calls, undefined for a call of anything else. */
function resultMethodOf(checker: ts.TypeChecker, call: ts.CallExpression): string | undefined {
  const method = checker.getResolvedSignature(call)?.declaration;
  // StateResult is the engine's name of the class.
  return method !== undefined &&
    ts.isMethodDeclaration(method) &&
    ts.isClassDeclaration(method.parent) &&
    method.parent.name?.text === "StateResult"
    ? method.name.getText()
    : undefined;
}

/**
 * The role of `call` from the nearest StateResult call that encloses it in its own file: its argument's role in
 * transition or ok, a move in any other method. Undefined when no StateResult call encloses it.
 */
function roleInEnclosingResult(checker: ts.TypeChecker, call: ts.Node): Pick<Built, "role" | "at"> | undefined {
  for (let node = call; node.parent !== undefined; node = node.parent) {
    // The climb crosses inline callbacks, `StateResult.ok(pick(() => s.on()))`: the argument they are written in gives
    // their role.
    const parent = node.parent;
    const method = ts.isCallExpression(parent) ? resultMethodOf(checker, parent) : undefined;
    if (method !== undefined) {
      const at = parent as ts.CallExpression;
      return { role: argumentRoles[method]?.[at.arguments.indexOf(node as ts.Expression)] ?? "move", at };
    }
  }
  return undefined;
}

/**
 * The role of the factory call `call`, reached through the calls `through` (see walkCalls): its role in the StateResult
 * call that encloses it (see roleInEnclosingResult), else that of the innermost call in `through` that has one, else a
 * move. An inline callback has no call of its own in `through`. A factory in a helper's body takes the role of the
 * helper's call in the row, so `StateResult.transition(opened(l), ...)` draws what `opened` builds as the next state.
 *
 * A role is read where the value is built, not where it is used: a factory built before and handed to StateResult
 * later is a move, and a transition whose temporary variant is built before the call draws no end.
 */
function roleOf(
  checker: ts.TypeChecker,
  call: ts.Node,
  through: readonly ts.CallExpression[],
): Pick<Built, "role" | "at"> {
  // A copy, reversed so the innermost call comes first; `through` stays outermost first.
  const innermostFirst = [...through].reverse();
  for (const site of [call, ...innermostFirst]) {
    const role = roleInEnclosingResult(checker, site);
    if (role !== undefined) {
      return role;
    }
  }
  return { role: "move" };
}

/**
 * The engine's folder, read from the program's first defineFlow call. Every row the diagram reads comes from a
 * defineFlow call, so the program holds one, and each such call resolves to the engine's function.
 */
function engineFolderFromFirstFlow(source: Source): string {
  return engineFolderOf(source, source.flows[0] as ts.CallExpression);
}

/**
 * What the row of `state`'s variant `variant` builds, read from `start`; undefined when it cannot follow `start`. Each
 * variant it builds comes with its role (see roleOf).
 *
 * A factory's call is recognized by its type, never by its text:
 * - a variant's factory;
 * - the row's own definition, `def(ctx)`, which gives the node's own instance, in the row's variant;
 * - a choice by a conditional, `(c ? s.on : s.dim)(x)`: each branch that is a factory. The call is listed as not
 *   followed when a branch is not one.
 *
 * A body is read once per row, at the first call that reaches it, so a helper called in two roles in one row is drawn
 * in the first. A helper the row only names is drawn in the role of the code that names it.
 */
function readRow(
  source: Source,
  start: ts.Node,
  state: string,
  variant: string,
):
  | {
      built: Built[];
      /**
       * Whether it calls StateResult's ok or transition, which take an instance the row's return type does not show.
       */
      callsOkOrTransition: boolean;
      unfollowed: ts.Node[];
    }
  | undefined {
  const { checker } = source;
  const built: Built[] = [];
  let callsOkOrTransition = false;
  const unfollowed = walkCalls(source, engineFolderFromFirstFlow(source), start, (call, through) => {
    const method = resultMethodOf(checker, call);
    callsOkOrTransition ||= method === "ok" || method === "transition";
    const callees = calleesOf(call.expression);
    const builds = callees.flatMap((callee) => {
      const type = checker.getTypeAtLocation(callee);
      const names = variantNamesOf(type) ?? (stateNameOfDefinition(type) === state ? [state, variant] : undefined);
      return names === undefined ? [] : [{ state: names[0], variant: names[1], ...roleOf(checker, call, through) }];
    });
    built.push(...builds);
    // A choice between a factory and anything else is not stopped at, so the walk lists it as not followed.
    return builds.length === callees.length;
  });
  return unfollowed.includes(start) ? undefined : { built, callsOkOrTransition, unfollowed };
}

// 3. Drawing the diagram

/** One definition as listStates lists it, and one of its variants. */
type ListedState = ReturnType<typeof listStates>[number];
type ListedVariant = ListedState["variants"][number];

/** An arrow of the diagram: from a variant or `[*]` to a variant, with its label. */
interface Arrow {
  from: string;
  to: string;
  label: string;
}

/** A line of the diagram that draws arrows: `<from> --> <to>: <labels>`, the labels joined by a comma. */
interface ArrowLine {
  /** `<from> --> <to>`: the line without its labels. */
  ends: string;
  /**
   * A Set: one row may bring its label to the arrow from its variant to itself more than once, by building that variant
   * twice or by building it and staying.
   */
  labels: Set<string>;
}

/** What the diagram is assembled from (see diagramText). */
interface Drawing {
  /**
   * The lines of the arrows by the state they are drawn in: drawStates gives each listed state its Map. An arrow from a
   * variant to itself is keyed by its ends, `<from> --> <to>`, so all of them are one line; any other by its whole
   * text.
   */
  readonly arrows: Map<string, Map<string, ArrowLine>>;
  /** The lines listed after the diagram. */
  readonly listed: Set<string>;
}

/** ` (failed end)` for a variant built where a failed end is, nothing otherwise: the label of its arrow says so. */
function failedMark(role: Role): string {
  return role === "failed" || role === "okFailed" ? " (failed end)" : "";
}

/**
 * The arrow of the row `row` of `variantId`, a parent's row, that puts a nested node in `entered`, a variant of another
 * drawn state. It enters that variant from `[*]` inside that state, labelled `<variantId> <row>`.
 * Of the roles, only a failed end shows: its label is marked ` (failed end)`.
 */
function entryArrow(variantId: string, row: string, entered: Built): Arrow {
  return {
    from: "[*]",
    to: `${entered.state}.${entered.variant}`,
    label: `${variantId} ${row}${failedMark(entered.role)}`,
  };
}

/**
 * The arrows of `end`, a variant of the row's own state built in the argument `next` or `failed` of
 * `StateResult.transition(next, temp, failed)`. They start from each temporary variant of the same call: those of the
 * row's state that `built` holds in that call's `temp`. The arrow to `next` is labelled `<row>`, the one to `failed`,
 * the failed end, `<row> (failed end)`.
 */
function endArrows(row: string, end: Built, built: readonly Built[]): Arrow[] {
  return built
    .filter((each) => each.at === end.at && each.role === "temp" && each.state === end.state)
    .map((temp) => ({
      from: `${end.state}.${temp.variant}`,
      to: `${end.state}.${end.variant}`,
      label: `${row}${failedMark(end.role)}`,
    }));
}

/**
 * The arrow of the row `row` of `variantId` that builds `moved`, a variant of its own state, anywhere except in a
 * transition's end. It moves the node from the row's variant there, labelled with the row:
 * - inside `temp` of `StateResult.transition(next, temp, failed)`, to the transition's temporary variant;
 * - inside `failed` of `StateResult.ok(next, failed)`, to the row's failed end, and its label says so.
 */
function moveArrow(variantId: string, row: string, moved: Built): Arrow {
  return { from: variantId, to: `${moved.state}.${moved.variant}`, label: `${row}${failedMark(moved.role)}` };
}

/** The arrow of the row `row` of `variantId` that leaves its node in place (see staysInPlace), labelled `<row>`. */
function stayArrow(variantId: string, row: string): Arrow {
  return { from: variantId, to: variantId, label: row };
}

/**
 * Adds `arrow` to the lines of `state`'s arrows, in the order first added; a state that is not drawn has no arrows. Two
 * arrows between two different variants are two lines. The arrows from a variant to itself are one line, which lists
 * their labels in the order added: Mermaid draws only one transition from a state to itself, the last one written.
 */
function drawArrow(drawing: Drawing, state: string, { from, to, label }: Arrow): void {
  const lines = drawing.arrows.get(state);
  if (lines === undefined) {
    return;
  }
  const ends = `${from} --> ${to}`;
  const key = from === to ? ends : `${ends}: ${label}`;
  const line = lines.get(key) ?? { ends, labels: new Set<string>() };
  line.labels.add(label);
  lines.set(key, line);
}

/**
 * Whether the row whose code is `rowCode` may leave its node in place, given whether its code calls StateResult's ok or
 * transition (`callsOkOrTransition`) and builds a variant of its own state (`buildsOwn`). It may when one of these
 * holds:
 * - it may answer props, which keep the node in its variant: `setEnabled: (mic, { enabled }) => ({ ...mic, enabled })`;
 * - it may ask for a call, which runs a handler and moves nothing: `resetEcho: (mic) => StateResult.call(...)`;
 * - it may answer an instance it was given and did not build, bare or through ok or transition:
 *   `dim: () => StateResult.ok(lamp)`, where `lamp` is the lamp's instance handed to the row.
 *
 * A row that can only ignore or refuse draws no arrow to its own variant.
 */
function staysInPlace(rowCode: RowCode, callsOkOrTransition: boolean, buildsOwn: boolean): boolean {
  const mayAnswerGivenInstance = (rowCode.mayBeInstance || callsOkOrTransition) && !buildsOwn;
  return rowCode.mayBeProps || rowCode.mayCall || mayAnswerGivenInstance;
}

/**
 * A row of a listed variant to draw: its group and its name there (see rowKey), and the label of its arrows. The label
 * is the row's name, but for a row named `<handler id>:<outcome>`, whose arrows the outcome alone labels.
 */
interface RowToDraw {
  group: Group;
  row: string;
  label: string;
}

/**
 * The rows of `variant` to draw, as listStates lists them, in this order: its signals', its facts', then its rows of
 * outcomes (rowsByHandler).
 */
function rowsToDraw(variant: ListedVariant): RowToDraw[] {
  const byName = (group: Group, names: readonly string[]) => names.map((row) => ({ group, row, label: row }));
  return [
    ...byName("signals", variant.signals),
    ...byName("facts", variant.facts),
    ...rowsByHandler(variant).map(
      ([handler, outcome]): RowToDraw => ({
        group: "outcomes",
        row: `${handler}:${outcome}`,
        label: outcome,
      }),
    ),
  ];
}

/**
 * Draws the row `row` of the group `group` of `state`'s variant `variant` into `drawing`: an arrow per variant its
 * code builds, by its role (entryArrow, endArrows, moveArrow), and one to its own variant when it stays (stayArrow),
 * each labelled `label`. Listed after the diagram:
 * - a row not read, drawn to a state `<state>?`: `%% not read, drawn to <state>?: <state>.<variant> <row>`. It is a
 *   row whose function the program does not give, whose return type is any or unknown, or that another definition of
 *   its state's name also has: the diagram knows a row by its state's name;
 * - each call or name its reading could not follow, once, which may build what was not seen:
 *   `%% not followed in <state>.<variant> <row>: <file>:<line> <callee or name>`.
 */
function drawRow(
  source: Source,
  drawing: Drawing,
  state: string,
  variant: string,
  { group, row, label }: RowToDraw,
): void {
  const variantId = `${state}.${variant}`;
  const rowCode = source.rows.get(rowKey(variantId, group, row));
  const reading = rowCode?.start === undefined ? undefined : readRow(source, rowCode.start, state, variant);
  if (rowCode === undefined || reading === undefined) {
    drawArrow(drawing, state, { from: variantId, to: `${state}?`, label });
    drawing.listed.add(`%% not read, drawn to ${state}?: ${variantId} ${row}`);
    return;
  }
  const { built, callsOkOrTransition, unfollowed } = reading;
  for (const each of built) {
    if (each.state !== state) {
      drawArrow(drawing, each.state, entryArrow(variantId, label, each));
    } else if (each.role === "next" || each.role === "failed") {
      for (const arrow of endArrows(label, each, built)) {
        drawArrow(drawing, state, arrow);
      }
    } else {
      drawArrow(drawing, state, moveArrow(variantId, label, each));
    }
  }
  const buildsOwn = built.some((each) => each.state === state);
  if (staysInPlace(rowCode, callsOkOrTransition, buildsOwn)) {
    drawArrow(drawing, state, stayArrow(variantId, label));
  }
  for (const site of unfollowed) {
    drawing.listed.add(`%% not followed in ${variantId} ${row}: ${placeOf(site)} ${site.getText()}`);
  }
}

/** A note beside `id` of `lines`, none when there are none. */
function note(id: string, lines: readonly string[]): string[] {
  return lines.length > 0 ? [`note right of ${id}`, ...lines.map((line) => `  ${line}`), "end note"] : [];
}

/** The lines of a variant's note: its declared handlers, each with its moment and its outcomes' names and kinds (a
 * timedOut is listed with kind rejected and its deadline, `after N ms`). */
function handlerLines(handlers: ListedVariant["handlers"]): string[] {
  return handlers.map((handler) => {
    const outcomes = handler.outcomes.map(
      (outcome) =>
        `${outcome.name} ${outcome.kind}${outcome.timeoutMs === undefined ? "" : ` after ${outcome.timeoutMs} ms`}`,
    );
    return `${handler.name} on ${handler.on}: ${outcomes.join(", ")}`;
  });
}

/** The lines of a definition's note: its events and the states its props may hold (`holds a or b in prop`). */
function stateLines(state: ListedState): string[] {
  return [
    ...(state.events.length > 0 ? [`events: ${state.events.join(", ")}`] : []),
    ...Object.entries(state.holds).map(([prop, held]) => `holds ${held.join(" or ")} in ${prop}`),
  ];
}

/** The diagram's text: each of `listedStates` with its variants, arrows and notes, then the lines `drawing` lists. */
function diagramText(listedStates: readonly ListedState[], drawing: Drawing): string {
  const lines = ["stateDiagram-v2"];
  for (const state of listedStates) {
    const inside = [
      ...state.variants.map((variant) => `state "${variant.name}" as ${state.name}.${variant.name}`),
      ...state.variants.filter((variant) => variant.initial).map((variant) => `[*] --> ${state.name}.${variant.name}`),
      // A cast: every listed state has its Map (see Drawing).
      ...[...(drawing.arrows.get(state.name) as Map<string, ArrowLine>).values()].map(
        ({ ends, labels }) => `${ends}: ${[...labels].join(", ")}`,
      ),
      ...state.variants.flatMap((variant) => note(`${state.name}.${variant.name}`, handlerLines(variant.handlers))),
    ];
    lines.push(
      `  state ${state.name} {`,
      ...inside.map((line) => `    ${line}`),
      "  }",
      ...note(state.name, stateLines(state)).map((line) => `  ${line}`),
    );
  }
  return `${[...lines, ...drawing.listed].join("\n")}\n`;
}

/**
 * A Mermaid state diagram of `definitions`, with those their `.holds()` declare (see listStates):
 * - one composite state per definition with its variants, and an arrow from `[*]` to each initial one;
 * - a note beside each variant with its declared handlers (handlerLines), and beside each definition with its events
 *   and held states (stateLines);
 * - the arrows of each row of defineFlow's rows object, read from its code wherever the object is written (drawRow);
 * - after the diagram, as Mermaid comments, each row it could not read and each call it could not follow.
 *
 * It builds the program of the files `options.tsconfig` names as checkOutcomes does, and throws when it does not
 * compile. Names are written into Mermaid's ids as they are: one with a hyphen, a space or a quote breaks the diagram.
 */
export function drawStates(
  definitions: Parameters<typeof listStates>[0],
  options: { readonly tsconfig: string },
): string {
  const program = compile(options.tsconfig);
  const flows = callsOf(program, definesFlow);
  const source: Source = { ...program, flows, rows: collectRows(flows, program.checker) };
  const listedStates = listStates(definitions);
  const drawing: Drawing = {
    arrows: new Map(listedStates.map((state) => [state.name, new Map<string, ArrowLine>()])),
    listed: new Set<string>(),
  };
  for (const state of listedStates) {
    for (const variant of state.variants) {
      for (const row of rowsToDraw(variant)) {
        drawRow(source, drawing, state.name, variant.name, row);
      }
    }
  }
  return diagramText(listedStates, drawing);
}
