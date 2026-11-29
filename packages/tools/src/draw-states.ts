/**
 * The state diagram: what the definitions are made of, from listStates, and where each row moves its node, from the
 * row's code.
 * - a row: what defineFlow gives a variant for one signal, fact or outcome, a function of its rows object;
 * - a role: where in a StateResult call a variant's factory is called, which says what the arrow it gives means;
 * - the walk (walk-calls.ts, walkCalls): how a row's code and the code it calls are read.
 *
 * The four kinds of arrow a row draws:
 * - an entry: into a variant of another state, from `[*]` inside it (entryArrow);
 * - an end: of a transition, from its temporary variant to its next or its failed end (endArrows);
 * - a move: from the row's variant to another of its own state (moveArrow);
 * - a stay: from the row's variant to itself, when the row may leave its node in place (staysInPlace).
 */
import { listStates } from "@state-flow/core";
import ts from "typescript";
import { callsOf, compile, engineFolderOf, placeOf } from "./program";
import { walkCalls } from "./walk-calls";

/** One definition as listStates lists it, and one of its variants. */
type ListedState = ReturnType<typeof listStates>[number];
type ListedVariant = ListedState["variants"][number];

/** The groups of defineFlow's rows object. */
type Group = "signals" | "facts" | "outcomes";

/** A row as the diagram looks it up: `<state>.<variant> <group> <row>`, its group named as defineFlow's rows object
 * names it. */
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

/**
 * Where a call of a variant's factory stands in its row: an argument of `StateResult.transition(next, temp, failed)`
 * (`next`, `temp`, `failed`), the argument `failed` of `StateResult.ok(next, failed)` (`okFailed`), or anywhere else
 * (`move`).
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
 * - a call: a StateResult whose type argument, `TCallId` of `StateResult<TCallId>` (result.ts), is not never.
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
        isStateResult(type) && (checker.getTypeArguments(type as ts.TypeReference)[0].flags & ts.TypeFlags.Never) === 0,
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
 * undefined for any other type.
 */
function variantNamesOf(type: ts.Type): [state: string, variant: string] | undefined {
  if (type.aliasSymbol?.name !== "StateVariant") {
    return undefined;
  }
  const names = (type.aliasTypeArguments ?? []) as readonly ts.StringLiteralType[];
  return [names[stateNameAt].value, names[variantNameAt].value];
}

/**
 * The state's name of a definition's type, recognized by the engine's name of the type, StateDefinition; undefined for
 * any other type.
 */
function stateNameOfDefinition(type: ts.Type): string | undefined {
  return type.aliasSymbol?.name === "StateDefinition"
    ? (type.aliasTypeArguments?.[stateNameAt] as ts.StringLiteralType).value
    : undefined;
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

/**
 * Where the reading of a row declared by `declared` that returns `returned` starts (see RowCode). A row is declared
 * where its rows object is written, in the call or elsewhere: `play: (s) => ...` is read from its value, `{ play }`
 * and `play(s) { ... }` from the declaration itself.
 */
function startOf(declared: ts.Declaration | undefined, returned: ts.Type): ts.Node | undefined {
  if (declared === undefined || (returned.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
    return undefined;
  }
  return ts.isPropertyAssignment(declared) ? declared.initializer : declared;
}

/** Each row of the rows object of the defineFlow call `call`, by its key (see rowKey), with its code. */
function rowsOf(call: ts.CallExpression, checker: ts.TypeChecker): Array<[string, RowCode]> {
  const [state, variant] = variantNamesOf(checker.getTypeAtLocation(call.arguments[0])) ?? [];
  const rows = checker.getTypeAtLocation(call.arguments[1]);
  return (["signals", "facts", "outcomes"] as const).flatMap((group) => {
    const rowsOfGroup = checker.getPropertyOfType(rows, group);
    return (rowsOfGroup ? checker.getPropertiesOfType(checker.getTypeOfSymbol(rowsOfGroup)) : []).map(
      (row): [string, RowCode] => {
        // A row may be undefined, which defineFlow takes as no row.
        const [signature] = checker.getTypeOfSymbol(row).getCallSignatures();
        const returned =
          signature === undefined ? checker.getUnknownType() : checker.getReturnTypeOfSignature(signature);
        return [
          rowKey(`${state}.${variant}`, group, row.name),
          { start: startOf(row.valueDeclaration, returned), ...answersOf(returned, checker) },
        ];
      },
    );
  });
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
function entryArrow(variantId: string, row: string, entered: Built): string {
  return `[*] --> ${entered.state}.${entered.variant}: ${variantId} ${row}${failedMark(entered.role)}`;
}

/**
 * The arrows of `end`, a variant of the row's own state built in the argument `next` or `failed` of
 * `StateResult.transition(next, temp, failed)`. They start from each temporary variant of the same call: those of the
 * row's state that `built` holds in that call's `temp`. The arrow to `next` is labelled `<row>`, the one to `failed`,
 * the failed end, `<row> (failed end)`.
 */
function endArrows(row: string, end: Built, built: readonly Built[]): string[] {
  return built
    .filter((each) => each.at === end.at && each.role === "temp" && each.state === end.state)
    .map((temp) => `${end.state}.${temp.variant} --> ${end.state}.${end.variant}: ${row}${failedMark(end.role)}`);
}

/**
 * The arrow of the row `row` of `variantId` that builds `moved`, a variant of its own state, anywhere except in a
 * transition's end. It moves the node from the row's variant there, labelled with the row:
 * - inside `temp` of `StateResult.transition(next, temp, failed)`, to the transition's temporary variant;
 * - inside `failed` of `StateResult.ok(next, failed)`, to the row's failed end, and its label says so.
 */
function moveArrow(variantId: string, row: string, moved: Built): string {
  return `${variantId} --> ${moved.state}.${moved.variant}: ${row}${failedMark(moved.role)}`;
}

/**
 * Whether the row whose code is `rowCode` may leave its node in place, an arrow to its own variant, given whether its
 * code calls StateResult's ok or transition (`passesInstance`) and builds a variant of its own state (`buildsOwn`). A
 * row that can only ignore or refuse draws no arrow to its own variant.
 */
function staysInPlace(rowCode: RowCode, passesInstance: boolean, buildsOwn: boolean): boolean {
  return (
    // It may answer props, which keep the node in its variant,
    rowCode.mayBeProps ||
    // or ask for a call (`StateResult.call`), which runs a handler and moves nothing,
    rowCode.mayCall ||
    // or answer an instance, bare or through StateResult's ok or transition, that it did not build: one it was given.
    ((rowCode.mayBeInstance || passesInstance) && !buildsOwn)
  );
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

/** The lines of a definition's note: its events and the states its props hold. */
function stateLines(state: ListedState): string[] {
  return [
    ...(state.events.length > 0 ? [`events: ${state.events.join(", ")}`] : []),
    ...Object.entries(state.holds).map(([prop, held]) => `holds ${held} in ${prop}`),
  ];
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
  const { checker } = program;
  const flows = callsOf(program, definesFlow);
  const code = new Map<string, RowCode>();
  // The keys that a second defineFlow call gives: rows of another definition of the state's name, which may differ.
  const clashes = new Set<string>();
  for (const [key, row] of flows.flatMap((call) => rowsOf(call, checker))) {
    if (code.has(key)) {
      clashes.add(key);
    }
    code.set(key, row);
  }
  const listedStates = listStates(definitions);

  /** The name of the StateResult method `call` calls, undefined for a call of anything else. */
  function resultMethodOf(call: ts.CallExpression): string | undefined {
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
   * The role of the factory call `call`, reached through the calls `through` (see walkCalls), the first that applies:
   * - in the nearest StateResult call that encloses it: its argument's role in transition or ok, a move elsewhere;
   * - the role of the call that reached its function;
   * - a move.
   *
   * A role is read where the factory's call stands. A factory built before and handed to StateResult later is a move,
   * and a transition whose temporary variant is built before the call draws no end.
   */
  function roleOf(call: ts.Node, through: readonly ts.CallExpression[]): Pick<Built, "role" | "at"> {
    for (let node = call; node.parent !== undefined; node = node.parent) {
      // The climb crosses inline callbacks, `StateResult.ok(pick(() => s.on()))`: they have no call of their own in
      // `through`, so the argument they are written in gives their role.
      const parent = node.parent;
      const method = ts.isCallExpression(parent) ? resultMethodOf(parent) : undefined;
      if (method !== undefined) {
        const at = parent as ts.CallExpression;
        return { role: argumentRoles[method]?.[at.arguments.indexOf(node as ts.Expression)] ?? "move", at };
      }
    }
    // No StateResult call encloses it, up to the file's root: the call that reached its function gives its role.
    const via = through.at(-1);
    return via === undefined ? { role: "move" } : roleOf(via, through.slice(0, -1));
  }

  /**
   * What the row of `state`'s variant `variant` builds, read from `start`; undefined when it cannot follow `start`:
   * - each variant it builds, with its role (see roleOf);
   * - whether it calls StateResult's ok or transition, which take an instance the row's return type does not show;
   * - the calls the reading could not follow.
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
    start: ts.Node,
    state: string,
    variant: string,
  ): { built: Built[]; passesInstance: boolean; unfollowed: ts.Node[] } | undefined {
    const built: Built[] = [];
    let passesInstance = false;
    // A defineFlow call is a call of the engine's; every row comes from one.
    const unfollowed = walkCalls(program, engineFolderOf(program, flows[0]), start, (call, through) => {
      const method = resultMethodOf(call);
      passesInstance ||= method === "ok" || method === "transition";
      const callees = calleesOf(call.expression);
      const builds = callees.flatMap((callee) => {
        const type = checker.getTypeAtLocation(callee);
        const names = variantNamesOf(type) ?? (stateNameOfDefinition(type) === state ? [state, variant] : undefined);
        return names === undefined ? [] : [{ state: names[0], variant: names[1], ...roleOf(call, through) }];
      });
      built.push(...builds);
      // A choice between a factory and anything else is not stopped at, so the walk lists it as not followed.
      return builds.length === callees.length;
    });
    return unfollowed.includes(start) ? undefined : { built, passesInstance, unfollowed };
  }

  // The arrows by the state they are drawn in, each once, though rows that share a function draw it twice; and the
  // lines listed after the diagram.
  const arrows = new Map(listedStates.map((state) => [state.name, new Set<string>()]));
  const listed = new Set<string>();

  /**
   * Draws the row `row` of the group `group` of `state`'s variant `variant`: an arrow per variant its code builds, by
   * its role (entryArrow, endArrows, moveArrow), and one to its own variant when it stays (staysInPlace). Listed after
   * the diagram:
   * - a row not read, drawn to a state `<state>?`: `%% not read, drawn to <state>?: <state>.<variant> <row>`. It is a
   *   row whose function the program does not give, whose return type is any or unknown, or that another definition of
   *   its state's name also has: the diagram knows a row by its state's name;
   * - each call its reading could not follow, once, which may build what was not seen:
   *   `%% not followed in <state>.<variant> <row>: <file>:<line> <callee>`.
   */
  function drawRow(state: string, variant: string, group: Group, row: string): void {
    const variantId = `${state}.${variant}`;
    const own = arrows.get(state) as Set<string>;
    const key = rowKey(variantId, group, row);
    const rowCode = clashes.has(key) ? undefined : code.get(key);
    const reading = rowCode?.start === undefined ? undefined : readRow(rowCode.start, state, variant);
    if (rowCode === undefined || reading === undefined) {
      own.add(`${variantId} --> ${state}?: ${row}`);
      listed.add(`%% not read, drawn to ${state}?: ${variantId} ${row}`);
      return;
    }
    const { built, passesInstance, unfollowed } = reading;
    for (const each of built) {
      if (each.state !== state) {
        // A state that is not drawn has no arrows.
        arrows.get(each.state)?.add(entryArrow(variantId, row, each));
      } else if (each.role === "next" || each.role === "failed") {
        for (const arrow of endArrows(row, each, built)) {
          own.add(arrow);
        }
      } else {
        own.add(moveArrow(variantId, row, each));
      }
    }
    const buildsOwn = built.some((each) => each.state === state);
    if (staysInPlace(rowCode, passesInstance, buildsOwn)) {
      own.add(`${variantId} --> ${variantId}: ${row}`);
    }
    for (const site of unfollowed) {
      listed.add(`%% not followed in ${variantId} ${row}: ${placeOf(site)} ${site.getText()}`);
    }
  }

  for (const state of listedStates) {
    for (const variant of state.variants) {
      for (const [group, rows] of [
        ["signals", variant.signals],
        ["facts", variant.facts],
        ["outcomes", variant.outcomeRows],
      ] as const) {
        for (const row of rows) {
          drawRow(state.name, variant.name, group, row);
        }
      }
    }
  }

  const lines = ["stateDiagram-v2"];
  for (const state of listedStates) {
    const inside = [
      ...state.variants.map((variant) => `state "${variant.name}" as ${state.name}.${variant.name}`),
      ...state.variants.filter((variant) => variant.initial).map((variant) => `[*] --> ${state.name}.${variant.name}`),
      ...(arrows.get(state.name) as Set<string>),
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
