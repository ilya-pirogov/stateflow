/**
 * The outcome check: the types keep an implementation to the outcomes its handler declares; this check reads the other
 * direction, that each declared outcome is answered somewhere in the implementation's calls.
 *
 * What it reads: the implementation given to addHandler, written in place or by a name; every function written inside
 * a body it reads, whether or not that function is ever called; and every function of the sources that a body it reads
 * calls by name. What it cannot see: a function of the sources that such a body only hands on (`.then(finish)`) or
 * constructs, whose answers do not count. A call or an implementation it cannot follow to a body (a parameter, a field,
 * a method of an interface, an overloaded function, `make()()`, `fn.bind(this)`) is listed as not followed.
 */
import ts from "typescript";
import { compile } from "./program";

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
   * as `<file>:<line> <callee>`; empty when it followed every one. A call of a library's function is not listed: it
   * cannot name the handler's outcomes.
   */
  readonly unfollowed: readonly string[];
}

/**
 * Lists every declared outcome that no walked body answers, but a `timedOut`, which the engine answers. It builds a
 * TypeScript program of the files `tsconfig` names, test files left out, and throws when that program does not
 * compile. In the program's own sources (its files but declaration files and those of packages, found through
 * node_modules) it takes each implementation given as the second argument of an `addHandler` call, reads the handler
 * from the type of the first argument, and walks the implementation's body and the body of every function a walked
 * body calls that is declared in the sources. An outcome counts as answered when a walked body calls one of that
 * handler's answer factories, `answer.gotStream(...)`, or the factory itself handed to a helper. Each registration is
 * checked on its own, so two implementations of one handler are each reported.
 */
export function checkOutcomes(options: { readonly tsconfig: string }): OutcomeFinding[] {
  const { checker, sources } = compile(options.tsconfig);

  function at(node: ts.Node): string {
    const file = node.getSourceFile();
    return `${file.fileName}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  }

  function propertyType(type: ts.Type, name: string): ts.Type {
    return checker.getTypeOfSymbol(checker.getPropertyOfType(type, name) as ts.Symbol);
  }

  /**
   * The outcome a call of an answer factory makes, undefined for any other call. A factory is told by where its
   * signature is declared, the engine's `Answers` type, not by what it returns: a function typed to return an outcome
   * may only throw.
   */
  function made(call: ts.CallExpression): ts.Type | undefined {
    const signature = checker.getResolvedSignature(call)?.declaration;
    const factory =
      signature !== undefined && ts.findAncestor(signature, ts.isTypeAliasDeclaration)?.name.text === "Answers";
    return factory ? checker.getTypeAtLocation(call) : undefined;
  }

  /**
   * What `expression` names: the declaration of its name, or the function a variable, property or parameter of that
   * name is initialized with (`const finish: Implementation<R> = () => ...`), which its annotation hides from its type;
   * `expression` itself when it names nothing, as a function written in place.
   */
  function declarationOf(expression: ts.Expression): ts.Node | undefined {
    const symbol = checker.getSymbolAtLocation(expression);
    if (symbol === undefined) {
      return expression;
    }
    // An imported name is an alias of the one its module declares.
    const declared = (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol).valueDeclaration;
    return declared !== undefined && ts.hasOnlyExpressionInitializer(declared) && declared.initializer !== undefined
      ? declared.initializer
      : declared;
  }

  /** The findings of `call`, `addHandler(<ref>, <implementation>)`, for the handler whose ref has the type `ref`. */
  function check(call: ts.CallExpression, ref: ts.Type): OutcomeFinding[] {
    // A declared handler's ref is a HandlerRef<id, declaration>; the declaration sits under a key only the engine
    // names, so both are read from the type's arguments.
    const [id, declaration] = checker.getTypeArguments(ref as ts.TypeReference);
    const outcomes = propertyType(declaration, "outcomes");
    const found = new Set<string>();
    const unfollowed = new Set<string>();
    const walked = new Set<ts.Node>();

    /**
     * Walks the body of the function `site` names, or lists `site` when what it names is in the sources and is no
     * function with a body there. A library's function is skipped.
     */
    function walk(site: ts.Expression): void {
      const declaration = declarationOf(site);
      if (declaration !== undefined && !sources.has(declaration.getSourceFile())) {
        return;
      }
      const body =
        declaration !== undefined && ts.isFunctionLike(declaration) && "body" in declaration
          ? declaration.body
          : undefined;
      if (body === undefined) {
        unfollowed.add(`${at(site)} ${site.getText()}`);
      } else if (!walked.has(body)) {
        // A recursive function is walked once.
        walked.add(body);
        visit(body);
      }
    }

    /** Takes every call under `node`, its nested functions included: an answer, or a function to walk. */
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node)) {
        const outcome = made(node);
        if (outcome === undefined) {
          walk(node.expression);
        } else if (checker.isTypeAssignableTo(id, propertyType(outcome, "handler"))) {
          found.add((propertyType(outcome, "name") as ts.StringLiteralType).value);
        }
      }
      node.forEachChild(visit);
    }

    walk(call.arguments[1]);
    return checker
      .getPropertiesOfType(outcomes)
      .filter((outcome) => checker.getPropertyOfType(checker.getTypeOfSymbol(outcome), "timeoutMs") === undefined)
      .filter((outcome) => !found.has(outcome.name))
      .map((outcome) => ({
        handler: (id as ts.StringLiteralType).value,
        outcome: outcome.name,
        registered: at(call),
        unfollowed: [...unfollowed],
      }));
  }

  /** Whether `node` registers an implementation: a call of StateManager.addHandler, however it is written. */
  function registers(node: ts.Node): node is ts.CallExpression {
    const method = ts.isCallExpression(node) ? checker.getResolvedSignature(node)?.declaration : undefined;
    return (
      method !== undefined &&
      ts.isMethodSignature(method) &&
      ts.isInterfaceDeclaration(method.parent) &&
      `${method.parent.name.text}.${method.name.getText()}` === "StateManager.addHandler"
    );
  }

  const findings: OutcomeFinding[] = [];
  function collect(node: ts.Node): void {
    if (registers(node)) {
      const ref = checker.getTypeAtLocation(node.arguments[0]);
      // A ref chosen at run time, `first ? a : b`, has a union type: the implementation is registered for each.
      for (const each of ref.isUnion() ? ref.types : [ref]) {
        findings.push(...check(node, each));
      }
    }
    node.forEachChild(collect);
  }
  for (const file of sources) {
    collect(file);
  }
  return findings;
}
