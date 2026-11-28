/**
 * The state diagram: what the definitions are made of, from listStates, and where each row moves its node, from the
 * row's code.
 */
import { listStates } from "@state-flow/core";
import ts from "typescript";
import { compile, walkCalls } from "./program";

/** One definition as listStates lists it, and one of its variants. */
type ListedState = ReturnType<typeof listStates>[number];
type ListedVariant = ListedState["variants"][number];

/** The groups of defineFlow's grouped form. */
type Group = "signals" | "facts" | "outcomes";

/**
 * A row as the diagram looks it up: `<state>.<variant> <group> <row>`, its group named as defineFlow's grouped form
 * names it.
 */
function rowKey(variantId: string, group: Group, row: string): string {
  return `${variantId} ${group} ${row}`;
}

/**
 * A row's code: the function its reading starts from, as the row's declaration gives it, undefined for a row the
 * diagram cannot read (one with no declaration, a property of a mapped type such as Record's, or whose return type is
 * any or unknown, which says nothing of what it answers); and what its return type says it may answer: props, an
 * instance, a call (`StateResult.call`).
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
 * What a row whose return type is `returned` may answer, by the types that type may be: props, a plain object type; an
 * instance, whose type, StateInstance, is an intersection; a call, a StateResult whose type argument, the id of the
 * handler it asks for, is not never. A StateResult is told by its name.
 */
function answersOf(
  returned: ts.Type,
  checker: ts.TypeChecker,
): Pick<RowCode, "mayBeProps" | "mayBeInstance" | "mayCall"> {
  const types = returned.isUnion() ? returned.types : [returned];
  const isResult = (type: ts.Type) => type.getSymbol()?.name === "StateResult";
  return {
    mayBeProps: types.some((type) => (type.flags & ts.TypeFlags.Object) !== 0 && !isResult(type)),
    mayBeInstance: types.some((type) => type.isIntersection()),
    mayCall: types.some(
      (type) =>
        isResult(type) && (checker.getTypeArguments(type as ts.TypeReference)[0].flags & ts.TypeFlags.Never) === 0,
    ),
  };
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

/**
 * The state's and the variant's names of a variant's type, StateVariant<TProps, TVariants, TSignals, TName, TVariant,
 * ...> (state.ts), undefined for any other type.
 */
function variantOf(type: ts.Type): [state: string, variant: string] | undefined {
  if (type.aliasSymbol?.name !== "StateVariant") {
    return undefined;
  }
  const [state, variant] = (type.aliasTypeArguments ?? []).slice(3, 5) as ts.StringLiteralType[];
  return [state.value, variant.value];
}

/**
 * The state's name of a definition's type, StateDefinition<TProps, TVariants, TSignals, TName, ...> (state.ts),
 * undefined for any other type.
 */
function definitionOf(type: ts.Type): string | undefined {
  return type.aliasSymbol?.name === "StateDefinition"
    ? (type.aliasTypeArguments?.[3] as ts.StringLiteralType).value
    : undefined;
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

/** Each row of the grouped form of the defineFlow call `call`, by its key (see rowKey), with its code. */
function rowsOf(call: ts.CallExpression, checker: ts.TypeChecker): Array<[string, RowCode]> {
  const [state, variant] = variantOf(checker.getTypeAtLocation(call.arguments[0])) ?? [];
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
 * Each row of defineFlow's grouped form is drawn from its code, wherever its rows object is written. It builds the
 * program of the files `options.tsconfig` names as checkOutcomes does, throws when it does not compile, and reads each
 * row's function as checkOutcomes reads an implementation (see walkCalls). A call of a variant's factory in what it
 * reads is told by its type, never by its text, and so is a call of the row's own definition, `def(ctx)`, which gives
 * the node's own instance, in the row's variant:
 * - a factory of the row's own state moves the node there: an arrow from the row's variant, labelled with the row;
 * - inside an argument of `StateResult.transition(next, temp, failed)`, the argument says what is drawn: the row moves
 *   the node to `temp`, and from `temp` the transition ends at `next`, labelled with the row, and at `failed`, its
 *   failed end, labelled `<row> (failed end)`. Inside `failed` of `StateResult.ok(next, failed)`, the arrow from the
 *   row's variant is its failed end, labelled so too. A factory a helper builds takes the role of the helper's call;
 * - a factory of another drawn state enters that variant: an arrow from `[*]` inside that state, labelled
 *   `<state>.<variant> <row>` of the row that builds it (a parent's row that puts a nested node there), marked as a
 *   failed end as above and with no other role;
 * - a row stays, an arrow to its own variant, when its return type may be props, or may ask for a call
 *   (`StateResult.call`), or when it may answer an instance, bare or handed to StateResult's ok or transition, while it
 *   calls no factory of its own state (it answers an instance it did not build). A row that can only ignore or refuse
 *   draws no arrow.
 * An arrow drawn twice in a state, by rows that share a function, is drawn once. A row whose function the program does
 * not give, whose return type is any or unknown, or that another definition of its state's name in the program also
 * has, since the diagram knows a row by its state's name, is drawn to a state `<state>?` of its definition and listed
 * after the diagram, `%% not read, drawn to <state>?: <state>.<variant> <row>`; so is a row of defineFlow's positional
 * form. Each call the reading could not follow to a body, which may build what was not seen, is listed once,
 * `%% not followed in <state>.<variant> <row>: <file>:<line> <callee>`, the file as the program names it.
 *
 * Limits: a role is read where a factory's call stands, so a factory built before and handed to StateResult later is
 * drawn as a move, and a transition whose temp is built so draws no end. A function's body is read once per row, at
 * the first call that reaches it, so a helper called in two roles in one row is drawn in the first. A function written
 * inside a row's code is read where it is written too, as checkOutcomes reads it, so a factory it builds is also drawn
 * by where the function is written. Props whose type is an intersection, `A & B`, are read as an instance. Names are
 * written into Mermaid's ids as they are: one with a hyphen, a space or a quote breaks the diagram.
 */
export function drawStates(
  definitions: Parameters<typeof listStates>[0],
  options: { readonly tsconfig: string },
): string {
  const program = compile(options.tsconfig);
  const { checker, sources } = program;
  const flows = [...sources].flatMap((file) => flowsIn(file, checker));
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
    return method !== undefined &&
      ts.isMethodDeclaration(method) &&
      ts.isClassDeclaration(method.parent) &&
      method.parent.name?.text === "StateResult"
      ? method.name.getText()
      : undefined;
  }

  /**
   * The role of the factory call `call`, reached through the calls `through` (see walkCalls): that of the argument of
   * the nearest call of StateResult's transition or ok it stands in, a move in any other argument; else the role of
   * the call that reached its function; else a move.
   */
  function roleOf(call: ts.Node, through: readonly ts.CallExpression[]): Pick<Built, "role" | "at"> {
    for (let node = call; node.parent !== undefined; node = node.parent) {
      const parent = node.parent;
      const method = ts.isCallExpression(parent) ? resultMethodOf(parent) : undefined;
      if (method !== undefined) {
        const at = parent as ts.CallExpression;
        return { role: argumentRoles[method]?.[at.arguments.indexOf(node as ts.Expression)] ?? "move", at };
      }
    }
    const via = through.at(-1);
    return via === undefined ? { role: "move" } : roleOf(via, through.slice(0, -1));
  }

  /**
   * What the row of `state`'s variant `variant` builds, read from `start`: each variant with its role, whether it calls
   * StateResult's ok or transition, which take an instance that the row's return type, a StateResult, does not show,
   * and the calls the reading could not follow; undefined when it cannot follow `start` itself.
   */
  function readRow(
    start: ts.Node,
    state: string,
    variant: string,
  ): { built: Built[]; passesInstance: boolean; unfollowed: ts.Node[] } | undefined {
    const built: Built[] = [];
    let passesInstance = false;
    // A defineFlow call is a call of the engine's, which tells the walk the engine's source; every row comes from one.
    const unfollowed = walkCalls(program, flows[0], start, (call, through) => {
      const method = resultMethodOf(call);
      passesInstance ||= method === "ok" || method === "transition";
      const type = checker.getTypeAtLocation(call.expression);
      const builds = variantOf(type) ?? (definitionOf(type) === state ? [state, variant] : undefined);
      if (builds !== undefined) {
        built.push({ state: builds[0], variant: builds[1], ...roleOf(call, through) });
      }
      return builds !== undefined;
    });
    return unfollowed.includes(start) ? undefined : { built, passesInstance, unfollowed };
  }

  // The arrows by the state they are drawn in, and the lines listed after the diagram.
  const arrows = new Map(listedStates.map((state) => [state.name, new Set<string>()]));
  const listed = new Set<string>();

  /** Draws the row `row` of the group `group` of `state`'s variant `variant`, and lists what it could not read. */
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
    for (const { state: target, variant: to, role, at } of built) {
      const failed = role === "failed" || role === "okFailed" ? " (failed end)" : "";
      if (target !== state) {
        // A state that is not drawn has no arrows.
        arrows.get(target)?.add(`[*] --> ${target}.${to}: ${variantId} ${row}${failed}`);
      } else if (role === "next" || role === "failed") {
        // An end starts from the temporary variant of its own transition.
        for (const temp of built.filter((each) => each.at === at && each.role === "temp" && each.state === state)) {
          own.add(`${state}.${temp.variant} --> ${state}.${to}: ${row}${failed}`);
        }
      } else {
        own.add(`${variantId} --> ${state}.${to}: ${row}${failed}`);
      }
    }
    const buildsOwn = built.some((each) => each.state === state);
    if (rowCode.mayBeProps || rowCode.mayCall || ((rowCode.mayBeInstance || passesInstance) && !buildsOwn)) {
      own.add(`${variantId} --> ${variantId}: ${row}`);
    }
    for (const site of unfollowed) {
      const file = site.getSourceFile();
      const line = file.getLineAndCharacterOfPosition(site.getStart()).line + 1;
      listed.add(`%% not followed in ${variantId} ${row}: ${file.fileName}:${line} ${site.getText()}`);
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
