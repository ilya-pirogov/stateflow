/**
 * The state diagram: what the definitions are made of, from listStates, and where each row moves its node, from the
 * row's type where the checker can tell it and otherwise from the moves a walk saw.
 */
import { listStates } from "@state-flow/core";
import ts from "typescript";
import { compile } from "./program";
import type { WalkMove } from "./walk";

/** One definition as listStates lists it, and one of its variants. */
type ListedState = ReturnType<typeof listStates>[number];
type ListedVariant = ListedState["variants"][number];

/** A row as the diagram looks it up: `<state>.<variant> <group> <row>`, its group named as defineFlow's grouped form
 * names it. */
function rowKey(variantId: string, group: "signals" | "facts" | "outcomes", row: string): string {
  return `${variantId} ${group} ${row}`;
}

/**
 * Whether a row that returns `returned` keeps its node in its variant: whether every type it may be is props, a plain
 * object type. An instance's type, StateInstance, is an intersection, which is no object type, and a StateResult is
 * told by its name.
 */
function isProps(returned: ts.Type): boolean {
  return (returned.isUnion() ? returned.types : [returned]).every(
    (type) => (type.flags & ts.TypeFlags.Object) !== 0 && type.getSymbol()?.name !== "StateResult",
  );
}

/** The calls of defineFlow in `node` and under it, defineFlow told by the name of the function a call resolves to. */
function flowsIn(node: ts.Node, checker: ts.TypeChecker): ts.CallExpression[] {
  const below = node.getChildren().flatMap((child) => flowsIn(child, checker));
  if (!ts.isCallExpression(node)) {
    return below;
  }
  const declaration = checker.getResolvedSignature(node)?.declaration;
  const defines =
    declaration !== undefined && ts.isFunctionDeclaration(declaration) && declaration.name?.text === "defineFlow";
  return defines ? [node, ...below] : below;
}

/** Each row of the grouped form of the defineFlow call `call`, by its key (see rowKey), with whether it stays. */
function rowsOf(call: ts.CallExpression, checker: ts.TypeChecker): Array<[string, boolean]> {
  // A variant's type is StateVariant<TProps, TVariants, TSignals, TName, TVariant, ...> (state.ts): its fourth and
  // fifth type arguments are the names of its state and its own.
  const [state, variant] = (checker.getTypeAtLocation(call.arguments[0]).aliasTypeArguments ?? [])
    .slice(3, 5)
    .map((name) => (name as ts.StringLiteralType).value);
  const rows = checker.getTypeAtLocation(call.arguments[1]);
  return (["signals", "facts", "outcomes"] as const).flatMap((group) => {
    const rowsOfGroup = checker.getPropertyOfType(rows, group);
    return (rowsOfGroup ? checker.getPropertiesOfType(checker.getTypeOfSymbol(rowsOfGroup)) : []).map(
      (row): [string, boolean] => {
        // A row may be undefined, which defineFlow takes as no row.
        const [signature] = checker.getTypeOfSymbol(row).getCallSignatures();
        return [
          rowKey(`${state}.${variant}`, group, row.name),
          signature !== undefined && isProps(checker.getReturnTypeOfSignature(signature)),
        ];
      },
    );
  });
}

/**
 * The arrows of the row `row` of the variant `id` of `state`, and its lines in the listing after the diagram, by the
 * first source that reads it: the checker, `stays`; the walk, its moves `seen`; or neither.
 */
function rowLines(state: string, id: string, row: string, stays: boolean, seen: readonly WalkMove[]) {
  if (stays) {
    return { arrows: [`${id} --> ${id}: ${row}`], listed: [] };
  }
  if (seen.length > 0) {
    return {
      arrows: seen.map((move) => `${id} --> ${state}.${move.to}: ${row}`),
      listed: [`%% only the moves a walk took: ${id} ${row}`],
    };
  }
  return { arrows: [`${id} --> ${state}?: ${row}`], listed: [`%% not read, drawn to ${state}?: ${id} ${row}`] };
}

/**
 * The arrows of the variant `variant` of `state`: its rows' in their order (see rowLines), then one per move of `moves`
 * from it that no row takes; and its rows' lines in the listing after the diagram.
 */
function variantLines(
  state: string,
  variant: ListedVariant,
  moves: readonly WalkMove[],
  stays: ReadonlyMap<string, boolean>,
) {
  const id = `${state}.${variant.name}`;
  const own = moves.filter((move) => move.state === state && move.from === variant.name);
  const rows = [
    ...variant.signals.map((row) => ({
      row,
      key: rowKey(id, "signals", row),
      seen: own.filter((move) => move.message === row),
    })),
    ...variant.facts.map((row) => ({
      row,
      key: rowKey(id, "facts", row),
      seen: own.filter((move) => move.message === row),
    })),
    // An outcome's answer is named "<handler id>:<outcome>" (see walk).
    ...variant.outcomeRows.map((row) => ({
      row,
      key: rowKey(id, "outcomes", row),
      seen: own.filter((move) => move.message.endsWith(`:${row}`)),
    })),
  ].map(({ row, key, seen }) => ({ seen, ...rowLines(state, id, row, stays.get(key) === true, seen) }));
  // The moves no row takes: the end of a declared transition from its temporary variant, under its dispatch's message,
  // and a nested node its parent's row rebuilt.
  const taken = new Set(rows.flatMap(({ seen }) => seen));
  const untaken = own.filter((move) => !taken.has(move));
  return {
    arrows: [
      ...rows.flatMap(({ arrows }) => arrows),
      ...untaken.map((move) => `${id} --> ${state}.${move.to}: ${move.message}`),
    ],
    listed: rows.flatMap(({ listed }) => listed),
  };
}

/** A note beside `id` of `lines`, none when there are none. */
function note(id: string, lines: readonly string[]): string[] {
  return lines.length > 0 ? [`note right of ${id}`, ...lines.map((line) => `  ${line}`), "end note"] : [];
}

/** The lines of a variant's note: its declared handlers, each with its moment and its outcomes. */
function handlerLines(handlers: ListedVariant["handlers"]): string[] {
  return handlers.map((handler) => {
    const outcomes = handler.outcomes.map(
      (outcome) =>
        `${outcome.name} ${outcome.kind}${outcome.timeoutMs === undefined ? "" : ` after ${outcome.timeoutMs} ms`}`,
    );
    return `${handler.name} on ${handler.on}: ${outcomes.join(", ")}`;
  });
}

/** The lines of a definition's note: its events and the states its props hold. */
function stateLines(state: ListedState): string[] {
  return [
    ...(state.events.length > 0 ? [`events: ${state.events.join(", ")}`] : []),
    ...Object.entries(state.holds).map(([prop, held]) => `holds ${held} in ${prop}`),
  ];
}

/**
 * A Mermaid state diagram of the definitions `definitions`, with those their `.holds()` declare (see listStates): one
 * composite state per definition, its variants inside it, an arrow from `[*]` to each initial one; a note beside a
 * variant lists its declared handlers, each with its moment and its outcomes' names and kinds (a timedOut's kind is
 * rejected, written with its deadline); a note beside a definition lists its events and the states its props hold.
 *
 * An arrow per move of a row, labelled with the row's name, from the first source that reads the row:
 * - the checker: a row of defineFlow's grouped form whose return type is props only keeps its node in its variant. It
 *   builds the program of the files `options.tsconfig` names as checkOutcomes does, and throws when it does not
 *   compile. It reads no other row: an instance's type names every variant of its state, a StateResult's none. It
 *   knows a row by its state's name, so it does not read a row that another definition of that name in the program
 *   also has;
 * - `options.moves`, the moves a walk saw (its report's `moves`): each move from the row's variant on a message the row
 *   takes, a signal or a fact of its name, or an outcome of its name answered by any handler. A walk sees only the
 *   moves it took, so the row is listed after the diagram, `%% only the moves a walk took: <state>.<variant> <row>`;
 * - else the row is drawn to a state `<state>?` of its definition and listed,
 *   `%% not read, drawn to <state>?: <state>.<variant> <row>`. A row that only ignores, refuses or asks for a call
 *   commits nothing, so neither source reads it.
 * A move of `options.moves` that no row of its variant takes, the end of a declared transition from its temporary
 * variant or a nested node its parent's row rebuilt, is drawn labelled with its message.
 *
 * Names are written into Mermaid's ids as they are: one with a hyphen, a space or a quote breaks the diagram.
 */
export function drawStates(
  definitions: Parameters<typeof listStates>[0],
  options: { readonly tsconfig: string; readonly moves?: readonly WalkMove[] },
): string {
  const { checker, sources } = compile(options.tsconfig);
  const rows = [...sources].flatMap((file) => flowsIn(file, checker)).flatMap((call) => rowsOf(call, checker));
  const stays = new Map<string, boolean>();
  for (const [key, staying] of rows) {
    // A key that a second defineFlow call gives is a row of another definition of the state's name, which may differ.
    stays.set(key, staying && !stays.has(key));
  }
  const lines = ["stateDiagram-v2"];
  const listed: string[] = [];
  for (const state of listStates(definitions)) {
    const drawn = state.variants.map((variant) => variantLines(state.name, variant, options.moves ?? [], stays));
    listed.push(...drawn.flatMap((each) => each.listed));
    const inside = [
      ...state.variants.map((variant) => `state "${variant.name}" as ${state.name}.${variant.name}`),
      ...state.variants.filter((variant) => variant.initial).map((variant) => `[*] --> ${state.name}.${variant.name}`),
      ...drawn.flatMap((each) => each.arrows),
      ...state.variants.flatMap((variant) => note(`${state.name}.${variant.name}`, handlerLines(variant.handlers))),
    ];
    lines.push(
      `  state ${state.name} {`,
      ...inside.map((line) => `    ${line}`),
      "  }",
      ...note(state.name, stateLines(state)).map((line) => `  ${line}`),
    );
  }
  return `${[...lines, ...listed].join("\n")}\n`;
}
