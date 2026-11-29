/**
 * The outcome check: the types keep an implementation to the outcomes its handler declares; this check reads the other
 * direction, that each declared outcome is answered somewhere in the implementation's calls.
 * - a registration: an `addHandler(ref, implementation)` call, which sets the implementation of one declared handler;
 * - an answer factory: one of the functions an implementation answers by, `answer.done()`, each making one outcome.
 */
import { listStates } from "@state-flow/core";
import ts from "typescript";
import { callsOf, compile, engineFolderOf, placeOf, walkCalls } from "./program";

/** A declared outcome that nothing answers. */
interface OutcomeFinding {
  /** The handler's id, `<state>.<variant>.<name>`. */
  readonly handler: string;
  /** The outcome's name, as its handler declares it. */
  readonly outcome: string;
  /**
   * The addHandler call, `<file>:<line>`, the file as the program names it; empty when no addHandler call the check
   * can read registers the handler.
   */
  readonly registered: string;
  /**
   * The calls in the walked bodies that reach no function body in the sources, so may answer what was not seen, each
   * as `<file>:<line> <callee>`; empty when it followed every one. A call of a library's or the engine's function is
   * not listed: the check reads the engine's answers by their calls, and nothing else there answers for the handler.
   */
  readonly unfollowed: readonly string[];
}

/**
 * An addHandler call whose handler the check cannot read: a generic helper's type parameter types its ref
 * (`ref: R`, `ref: HandlerRef<Id>`, `refs[key]`), so it names no one handler. It lists itself in `unfollowed`, and
 * registers nothing the check can see: a declared handler that only such calls register has its outcomes listed too.
 */
type UnreadRegistration = Pick<OutcomeFinding, "registered" | "unfollowed">;

/**
 * Whether `signature` is an answer factory's. A factory is recognized by where its signature is declared, inside the
 * engine's type named `Answers`, not by what it returns: a function typed to return an outcome may only throw.
 */
function isAnswerFactory(signature: ts.Signature): boolean {
  return (
    signature.declaration !== undefined &&
    ts.findAncestor(signature.declaration, ts.isTypeAliasDeclaration)?.name.text === "Answers"
  );
}

/**
 * Lists the declared outcomes that nothing answers, a `timedOut` aside, which the engine answers: each outcome that the
 * implementation an `addHandler` call registers does not answer, whatever handler it registers, and each outcome of a
 * handler of `definitions`, or of the definitions they hold at any depth (see listStates), that no `addHandler` call
 * registers, with `registered` empty. It builds a TypeScript program of the files `tsconfig` names, test files left
 * out, and throws when that program does not compile. In the program's own sources (its files except declaration files
 * and those of packages, found through node_modules) it takes each implementation given as the second argument of an
 * `addHandler` call, reads the handler from the type of the first argument, and walks the implementation as walkCalls
 * does, within its limits. An outcome counts as answered when a walked body calls one of that handler's answer
 * factories, `answer.gotStream(...)`, or hands the factory to a call, `.catch(answer.lost)` (see isAnswerFactory). Each
 * registration is checked on its own, so two implementations of one handler are each reported.
 */
export function checkOutcomes(
  definitions: Parameters<typeof listStates>[0],
  options: { readonly tsconfig: string },
): Array<OutcomeFinding | UnreadRegistration> {
  const program = compile(options.tsconfig);
  const { checker } = program;
  // The ids of the handlers the addHandler calls register, which check records.
  const registeredIds = new Set<string>();

  function propertyType(type: ts.Type, name: string): ts.Type {
    return checker.getTypeOfSymbol(checker.getPropertyOfType(type, name) as ts.Symbol);
  }

  /** The outcome that `site` makes when it is an answer factory; undefined for anything else. */
  function made(site: ts.Expression): ts.Type | undefined {
    const [signature] = checker.getTypeAtLocation(site).getCallSignatures();
    return signature !== undefined && isAnswerFactory(signature)
      ? checker.getReturnTypeOfSignature(signature)
      : undefined;
  }

  /**
   * Whether `outcome`, a property of a declaration's `outcomes`, is a `timedOut`: the engine answers one itself, at its
   * deadline, so no implementation answers it. It is recognized by its `timeoutMs`, which the engine's timedOut
   * declares.
   */
  function isTimedOut(outcome: ts.Symbol): boolean {
    return checker.getPropertyOfType(checker.getTypeOfSymbol(outcome), "timeoutMs") !== undefined;
  }

  /**
   * The id and the declaration of the one handler a ref of the type `ref` names; undefined for a ref that names no one
   * handler. A declared handler's ref is a HandlerRef<id, declaration>, the engine's type; its declaration sits under a
   * key only the engine names, so both are read from the type's arguments. Only a ref of one handler has a string
   * literal for its id.
   */
  function handlerOf(ref: ts.Type): { id: ts.StringLiteralType; declaration: ts.Type } | undefined {
    // getTypeArguments reads only a TypeReference, which a generic helper's type parameter `R` is not.
    const isReference =
      (ref.flags & ts.TypeFlags.Object) !== 0 && ((ref as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0;
    const [id, declaration] = isReference ? checker.getTypeArguments(ref as ts.TypeReference) : [];
    return id?.isStringLiteral() ? { id, declaration } : undefined;
  }

  /**
   * The findings of `call`, `addHandler(<ref>, <implementation>)`, for the handler whose ref has the type `ref`, whose
   * id it records in `registeredIds`.
   */
  function check(call: ts.CallExpression, ref: ts.Type): Array<OutcomeFinding | UnreadRegistration> {
    const handler = handlerOf(ref);
    if (handler === undefined) {
      return [{ registered: placeOf(call), unfollowed: [`${placeOf(call)} ${call.expression.getText()}`] }];
    }
    const { id, declaration } = handler;
    registeredIds.add(id.value);
    const outcomes = propertyType(declaration, "outcomes");
    const found = new Set<string>();
    const sites = walkCalls(program, engineFolderOf(program, call), call.arguments[1], (node) => {
      const called = made(node.expression);
      const handedOn = node.arguments.map(made);
      for (const outcome of [called, ...handedOn]) {
        // The engine's outcome type, Outcome<Id, Name>, carries its handler's id and its own name as literal types. An
        // outcome another handler's factory makes does not count: the engine refuses it from this handler (SF053). One
        // whose handler type takes this id, `string` in a factory typed for any handler, may be this handler's.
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
      .filter((outcome) => !isTimedOut(outcome))
      .filter((outcome) => !found.has(outcome.name))
      .map((outcome) => ({ handler: id.value, outcome: outcome.name, registered: placeOf(call), unfollowed }));
  }

  /** Whether `method`, a declaration a call resolves to, is StateManager.addHandler, however the call is written,
   * recognized by the engine's names of the interface and the method. */
  function registers(method: ts.Declaration): boolean {
    return (
      ts.isMethodSignature(method) &&
      ts.isInterfaceDeclaration(method.parent) &&
      `${method.parent.name.text}.${method.name.getText()}` === "StateManager.addHandler"
    );
  }

  const unanswered = callsOf(program, registers).flatMap((call) => {
    const ref = checker.getTypeAtLocation(call.arguments[0]);
    // A ref chosen at run time, `first ? a : b`, has a union type: the implementation is registered for each.
    return (ref.isUnion() ? ref.types : [ref]).flatMap((each) => check(call, each));
  });
  const unregistered = listStates(definitions)
    .flatMap((state) => state.variants)
    .flatMap((variant) => variant.handlers)
    .filter((handler) => !registeredIds.has(handler.id))
    .flatMap((handler) =>
      handler.outcomes
        // A timedOut lists its deadline, as its type declares it (see isTimedOut).
        .filter((outcome) => outcome.timeoutMs === undefined)
        .map((outcome) => ({ handler: handler.id, outcome: outcome.name, registered: "", unfollowed: [] })),
    );
  return [...unanswered, ...unregistered];
}
