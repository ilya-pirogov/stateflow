/**
 * The outcome check: the types keep an implementation to the outcomes its handler declares; this check reads the other
 * direction, that each declared outcome is answered somewhere in the implementation's calls.
 */
import ts from "typescript";
import { callsOf, compile, engineFolderOf, placeOf, walkCalls } from "./program";

/** A declared outcome that no walked body answers. */
interface OutcomeFinding {
  /** The handler's id, `<state>.<variant>.<name>`. */
  readonly handler: string;
  /** The outcome's name, as its handler declares it. */
  readonly outcome: string;
  /** The addHandler call, `<file>:<line>`, the file as the program names it. */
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
 * (`ref: R`, `ref: HandlerRef<Id>`, `refs[key]`), so it names no one handler. It lists itself in `unfollowed`.
 */
type UnreadRegistration = Pick<OutcomeFinding, "registered" | "unfollowed">;

/**
 * Lists every declared outcome that no walked body answers, but a `timedOut`, which the engine answers. It builds a
 * TypeScript program of the files `tsconfig` names, test files left out, and throws when that program does not
 * compile. In the program's own sources (its files but declaration files and those of packages, found through
 * node_modules) it takes each implementation given as the second argument of an `addHandler` call, reads the handler
 * from the type of the first argument, and walks the implementation as walkCalls does, within its limits. An outcome
 * counts as answered when a walked body calls one of that handler's answer factories, `answer.gotStream(...)`, or hands
 * the factory to a call, `.catch(answer.lost)`. A factory is told by where its signature is declared, the engine's
 * `Answers` type, not by what it returns: a function typed to return an outcome may only throw. Each registration is
 * checked on its own, so two implementations of one handler are each reported.
 */
export function checkOutcomes(options: { readonly tsconfig: string }): Array<OutcomeFinding | UnreadRegistration> {
  const program = compile(options.tsconfig);
  const { checker } = program;

  function propertyType(type: ts.Type, name: string): ts.Type {
    return checker.getTypeOfSymbol(checker.getPropertyOfType(type, name) as ts.Symbol);
  }

  /** The outcome that `site` makes when it is an answer factory; undefined for anything else. */
  function made(site: ts.Expression): ts.Type | undefined {
    const signature = checker.getTypeAtLocation(site).getCallSignatures()[0];
    const factory =
      signature?.declaration !== undefined &&
      ts.findAncestor(signature.declaration, ts.isTypeAliasDeclaration)?.name.text === "Answers";
    return factory ? checker.getReturnTypeOfSignature(signature) : undefined;
  }

  /** The findings of `call`, `addHandler(<ref>, <implementation>)`, for the handler whose ref has the type `ref`. */
  function check(call: ts.CallExpression, ref: ts.Type): Array<OutcomeFinding | UnreadRegistration> {
    // A declared handler's ref is a HandlerRef<id, declaration>; the declaration sits under a key only the engine
    // names, so both are read from the type's arguments. Only a ref of one handler has a string literal for its id.
    const isReference =
      (ref.flags & ts.TypeFlags.Object) !== 0 && ((ref as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0;
    const [id, declaration] = isReference ? checker.getTypeArguments(ref as ts.TypeReference) : [];
    if (!id?.isStringLiteral()) {
      return [{ registered: placeOf(call), unfollowed: [`${placeOf(call)} ${call.expression.getText()}`] }];
    }
    const outcomes = propertyType(declaration, "outcomes");
    const found = new Set<string>();
    const sites = walkCalls(program, engineFolderOf(program, call), call.arguments[1], (node) => {
      const called = made(node.expression);
      const handedOn = node.arguments.map(made);
      for (const outcome of [called, ...handedOn]) {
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
      .filter((outcome) => checker.getPropertyOfType(checker.getTypeOfSymbol(outcome), "timeoutMs") === undefined)
      .filter((outcome) => !found.has(outcome.name))
      .map((outcome) => ({ handler: id.value, outcome: outcome.name, registered: placeOf(call), unfollowed }));
  }

  /** Whether `method`, a declaration a call resolves to, is StateManager.addHandler, however the call is written. */
  function registers(method: ts.Declaration): boolean {
    return (
      ts.isMethodSignature(method) &&
      ts.isInterfaceDeclaration(method.parent) &&
      `${method.parent.name.text}.${method.name.getText()}` === "StateManager.addHandler"
    );
  }

  return callsOf(program, registers).flatMap((call) => {
    const ref = checker.getTypeAtLocation(call.arguments[0]);
    // A ref chosen at run time, `first ? a : b`, has a union type: the implementation is registered for each.
    return (ref.isUnion() ? ref.types : [ref]).flatMap((each) => check(call, each));
  });
}
