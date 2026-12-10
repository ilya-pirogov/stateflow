/**
 * The outcome check. The types keep an implementation to the outcomes its handler declares. This check reads the other
 * direction: each declared outcome is answered somewhere in the implementation's calls.
 * - a registration: an `implement(ref, implementation)` call, which sets the implementation of one declared handler;
 * - an answer factory: one of the functions an implementation answers by, `answer.done()`, each making one outcome;
 * - the walk (walk-calls.ts, walkCalls): how the check reads an implementation's code and the code it calls.
 */
import { listStates } from "@state-flow/core";
import ts from "typescript";
import { callsOf, compile, engineFolderOf, folderOf, placeOf } from "./program";
import { walkCalls } from "./walk-calls";

/** A declared outcome that nothing answers. */
interface UnansweredOutcome {
  readonly kind: "unanswered";
  /** The handler's id, `<state>.<variant>.<name>`. */
  readonly handler: string;
  /** The outcome's name, as its handler declares it. */
  readonly outcome: string;
  /**
   * The implement call, `<file>:<line>`, the file as the program names it; empty when no implement call the check
   * can read registers the handler.
   */
  readonly registered: string;
  /**
   * The calls and names in the walked bodies that reach no function body in the sources, each as
   * `<file>:<line> <callee or name>`: they may answer what was not seen. Empty when it followed every one. A call of a
   * library's or the engine's function is not listed: the check reads the engine's answers by their calls, and nothing
   * else there answers for the handler.
   */
  readonly unfollowed: readonly string[];
}

/**
 * An implement call whose handler the check cannot read: a generic helper's type parameter types its ref
 * (`ref: R`, `ref: HandlerRef<Id>`, `refs[key]`), so it names no one handler, or the ref is written as a spread
 * argument (`implement(...pair)`). It lists itself in `unfollowed`, and registers nothing the check can see: a declared
 * handler that only such calls register has its outcomes listed too.
 */
type UnreadRegistration = { readonly kind: "unread" } & Pick<UnansweredOutcome, "registered" | "unfollowed">;

/**
 * Whether `signature` is an answer factory's. A factory is recognized by where its signature is declared: inside the
 * type alias `Answers` of the engine's folder (outcomes.ts). A project's own type of that name is not the engine's.
 * What a signature returns does not tell: a function typed to return an outcome may only throw.
 *
 * The engine's folder is that of the `StateManager.implement` a registration calls (see registers): the engine
 * declares `implement` and `Answers` in one folder, in its source and in its build. A project that declares its own
 * `StateManager` with an `implement` beside its own `Answers` is taken for the engine.
 */
function isAnswerFactory(signature: ts.Signature, engineFolder: string): boolean {
  const declared = signature.declaration;
  return (
    declared !== undefined &&
    folderOf(declared) === engineFolder &&
    ts.findAncestor(declared, ts.isTypeAliasDeclaration)?.name.text === "Answers"
  );
}

/** The place of `Id`, the handler's id, among the type arguments of the engine's `HandlerRef<Id, S>` (outcomes.ts). */
const handlerIdAt = 0;
/** The place of `S`, the handler's declaration, among the type arguments of `HandlerRef<Id, S>`. */
const declarationAt = 1;

/**
 * Lists the declared outcomes that nothing answers, a `timedOut` and a `threw` aside, which the engine answers, and the
 * registrations it cannot read. Each finding says its `kind`:
 * - `unanswered`: an outcome that the implementation an `implement` call registers does not answer, whatever handler
 *   it registers;
 * - `unanswered` with `registered` empty: an outcome of a handler of `definitions`, or of the definitions they hold at
 *   any depth (see listStates), that no `implement` call registers;
 * - `unread`: an `implement` call whose handler it cannot read (see UnreadRegistration).
 *
 * It builds a TypeScript program of the files `tsconfig` names, test files left out, and throws when that program does
 * not compile. In the program's own sources it reads the handler from the type of an `implement` call's first
 * argument. It walks the second, the implementation, as walkCalls does, within its limits. An outcome counts as
 * answered when a walked body calls one of that handler's answer factories, `answer.gotStream(...)`, or hands the
 * factory to a call, `.catch(answer.lost)`. Each registration is checked on its own, so two implementations of one
 * handler are each reported.
 */
export function checkOutcomes(
  definitions: Parameters<typeof listStates>[0],
  options: { readonly tsconfig: string },
): Array<UnansweredOutcome | UnreadRegistration> {
  const program = compile(options.tsconfig);
  const { checker } = program;

  function propertyType(type: ts.Type, name: string): ts.Type {
    return checker.getTypeOfSymbol(checker.getPropertyOfType(type, name) as ts.Symbol);
  }

  /** The outcome that `site` makes when it is an answer factory of the engine in `engineFolder`; else undefined. */
  function made(site: ts.Expression, engineFolder: string): ts.Type | undefined {
    const [signature] = checker.getTypeAtLocation(site).getCallSignatures();
    return signature !== undefined && isAnswerFactory(signature, engineFolder)
      ? checker.getReturnTypeOfSignature(signature)
      : undefined;
  }

  /**
   * Whether `outcome`, a property of a declaration's `outcomes`, is a `timedOut` or a `threw`: the engine answers one
   * itself, at its deadline or on the run's failure, so no implementation answers it. It is recognized by its mark,
   * `timeoutMs` or `threw`, which the engine's `TimedOutSpec` and `ThrewSpec` declare (outcomes.ts).
   */
  function isEngineAnswered(outcome: ts.Symbol): boolean {
    const type = checker.getTypeOfSymbol(outcome);
    return (
      checker.getPropertyOfType(type, "timeoutMs") !== undefined ||
      checker.getPropertyOfType(type, "threw") !== undefined
    );
  }

  /**
   * The id and the declaration of the one handler a ref of the type `ref` names; undefined for a ref that names no one
   * handler. Only a ref of one handler has a string literal for its id. Both are read from the type's arguments (see
   * handlerIdAt): the declaration sits under a key only the engine names.
   */
  function handlerOf(ref: ts.Type): { id: ts.StringLiteralType; declaration: ts.Type } | undefined {
    // getTypeArguments reads only a TypeReference, which a generic helper's type parameter `R` is not.
    const isReference =
      (ref.flags & ts.TypeFlags.Object) !== 0 && ((ref as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0;
    const typeArguments = isReference ? checker.getTypeArguments(ref as ts.TypeReference) : [];
    const id = typeArguments[handlerIdAt];
    // A cast: a HandlerRef whose id is a string literal has its declaration too.
    return id?.isStringLiteral() ? { id, declaration: typeArguments[declarationAt] as ts.Type } : undefined;
  }

  /**
   * The findings of `call`, `implement(<ref>, <implementation>)`. `handler` is the one handler its ref names, or
   * undefined when it names none: the registration is then reported as not read.
   */
  function check(
    call: ts.CallExpression,
    handler: ReturnType<typeof handlerOf>,
  ): Array<UnansweredOutcome | UnreadRegistration> {
    if (handler === undefined) {
      return [
        { kind: "unread", registered: placeOf(call), unfollowed: [`${placeOf(call)} ${call.expression.getText()}`] },
      ];
    }
    const { id, declaration } = handler;
    // HandlerSpec's `outcomes` (outcomes.ts).
    const outcomes = propertyType(declaration, "outcomes");
    const found = new Set<string>();
    const engineFolder = engineFolderOf(program, call);
    // A cast: see the registrations below.
    const sites = walkCalls(program, engineFolder, call.arguments[1] as ts.Expression, (node) => {
      const called = made(node.expression, engineFolder);
      const handedOn = node.arguments.map((argument) => made(argument, engineFolder));
      for (const outcome of [called, ...handedOn]) {
        // The engine's `Outcome<Id, Name>` (outcomes.ts) carries its handler's id in `handler` and its own name in
        // `name`, as literal types. Another handler's outcome does not count: the engine refuses it here (SF053). One
        // whose `handler` takes this id, `string` in a factory typed for any handler, may be this handler's.
        if (outcome !== undefined && checker.isTypeAssignableTo(id, propertyType(outcome, "handler"))) {
          found.add((propertyType(outcome, "name") as ts.StringLiteralType).value);
        }
      }
      // A factory's call is the check's own: there is nothing to follow.
      return called !== undefined;
    });
    const unfollowed = [...new Set(sites.map((site) => `${placeOf(site)} ${site.getText()}`))];
    return checker
      .getPropertiesOfType(outcomes)
      .filter((outcome) => !isEngineAnswered(outcome))
      .filter((outcome) => !found.has(outcome.name))
      .map(
        (outcome): UnansweredOutcome => ({
          kind: "unanswered",
          handler: id.value,
          outcome: outcome.name,
          registered: placeOf(call),
          unfollowed,
        }),
      );
  }

  /**
   * Whether `method`, a declaration a call resolves to, is `StateManager.implement`, however the call is written.
   * It is recognized by the engine's names of the interface and the method (handlers.ts).
   */
  function registers(method: ts.Declaration): boolean {
    return (
      ts.isMethodSignature(method) &&
      ts.isInterfaceDeclaration(method.parent) &&
      `${method.parent.name.text}.${method.name.getText()}` === "StateManager.implement"
    );
  }

  const registrations = callsOf(program, registers).flatMap((call) => {
    // A cast: a call that compiles has a first argument. One written as a spread, `implement(...pair)`, shows no ref
    // apart: it is read as unknown, which names no handler.
    const first = call.arguments[0] as ts.Expression;
    const ref = ts.isSpreadElement(first) ? checker.getUnknownType() : checker.getTypeAtLocation(first);
    // A ref chosen at run time, `first ? a : b`, has a union type: the implementation is registered for each.
    return (ref.isUnion() ? ref.types : [ref]).map((each) => ({ call, handler: handlerOf(each) }));
  });
  // A registration not read names no handler, and so adds no id.
  const registeredIds = new Set(registrations.flatMap(({ handler }) => handler?.id.value ?? []));
  const unanswered = registrations.flatMap(({ call, handler }) => check(call, handler));
  const unregistered = listStates(definitions)
    .flatMap((state) => state.variants)
    .flatMap((variant) => variant.handlers)
    .filter((handler) => !registeredIds.has(handler.id))
    .flatMap((handler) =>
      handler.outcomes
        // A timedOut lists its deadline and a threw its mark, as their types declare them (see isEngineAnswered).
        .filter((outcome) => outcome.timeoutMs === undefined && outcome.threw === undefined)
        .map(
          (outcome): UnansweredOutcome => ({
            kind: "unanswered",
            handler: handler.id,
            outcome: outcome.name,
            registered: "",
            unfollowed: [],
          }),
        ),
    );
  return [...unanswered, ...unregistered];
}
