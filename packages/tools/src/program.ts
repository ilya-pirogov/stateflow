/**
 * The TypeScript program the checks that read code build: the files a tsconfig names, with its type checker.
 */
import ts from "typescript";

/**
 * Test and benchmark files, by the names vitest and jest look for by default: what they define and register is not
 * shipped. They stay out of the program unless shipped code imports one.
 */
const testFile = /\.(test|spec|bench|benchmark)\.[cm]?[jt]sx?$/;

const formatHost: ts.FormatDiagnosticsHost = {
  getCanonicalFileName: (name) => name,
  getCurrentDirectory: ts.sys.getCurrentDirectory,
  getNewLine: () => ts.sys.newLine,
};

/**
 * Throws `diagnostics`, if any: a check reads the program's types, which mean nothing while its tsconfig cannot be
 * read or it does not compile (an import that does not resolve is `any`).
 */
function refuse(diagnostics: readonly ts.Diagnostic[]): void {
  if (diagnostics.length > 0) {
    throw new Error(ts.formatDiagnostics(diagnostics, formatHost));
  }
}

/** A compiled program: its type checker, and its own sources (see compile). */
type Program = { checker: ts.TypeChecker; sources: Set<ts.SourceFile> };

/**
 * The program of the files `tsconfig` names, test files left out, and its own sources: its files except declaration
 * files and those of packages (found through node_modules). Throws when the program does not compile.
 */
export function compile(tsconfig: string): Program {
  const config = ts.getParsedCommandLineOfConfigFile(tsconfig, undefined, {
    ...ts.sys,
    // It throws, so the result is never undefined.
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => refuse([diagnostic]),
  }) as ts.ParsedCommandLine;
  const program = ts.createProgram(
    config.fileNames.filter((file) => !testFile.test(file)),
    config.options,
  );
  refuse([...config.errors, ...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()]);
  return {
    checker: program.getTypeChecker(),
    sources: new Set(
      program
        .getSourceFiles()
        .filter((file) => !file.isDeclarationFile && !program.isSourceFileFromExternalLibrary(file)),
    ),
  };
}

/** `<file>:<line>` of `node`, the file as the program names it and the line counted from 1. */
export function placeOf(node: ts.Node): string {
  const file = node.getSourceFile();
  return `${file.fileName}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
}

/** The folder of the file `node` is in, as the program names it: TypeScript writes every path with "/". */
function folderOf(node: ts.Node): string {
  const file = node.getSourceFile().fileName;
  return file.slice(0, file.lastIndexOf("/"));
}

/**
 * The calls in the program's own sources, in the order they are written, of a function or method whose declaration,
 * as the checker resolves the call, `matches` accepts.
 */
export function callsOf({ checker, sources }: Program, matches: (declaration: ts.Declaration) => boolean) {
  const calls: ts.CallExpression[] = [];
  function visit(node: ts.Node): void {
    const declaration = ts.isCallExpression(node) ? checker.getResolvedSignature(node)?.declaration : undefined;
    if (declaration !== undefined && matches(declaration)) {
      calls.push(node as ts.CallExpression);
    }
    node.forEachChild(visit);
  }
  for (const file of sources) {
    visit(file);
  }
  return calls;
}

/** The engine's source folder: that of the file declaring the engine's function that `engineCall` calls. */
export function engineFolderOf({ checker }: Program, engineCall: ts.CallExpression): string {
  return folderOf(checker.getResolvedSignature(engineCall)?.declaration as ts.Node);
}

/**
 * Walks the function `start` is or names, and every function of the program's own sources that the walked code calls
 * or names, each body once. `stopAt` is told every call in the walked bodies, with the calls that led to the body it is
 * in, outermost first (none in `start`'s own); it returns true for a call the walk stops at, the check's own (an
 * answer, a factory), which is not followed. Returns what it could not follow to a body in the sources: `start`, or a
 * call's callee.
 *
 * This is how checkOutcomes and drawStates read code, by one rule: what a name holds is walked when the walked code
 * names it, wherever it is declared, by a call or any other use (handing it on, returning it, storing it, spreading it,
 * destructuring it, constructing it). What a name holds is the function it declares, or what is written in the value
 * of a const, a property or a class up to a call or another function: its functions (an object literal's methods, a
 * class's, a function under a cast) and the names written there. Hence:
 * - A function or a name written in what a local binding holds counts only through the binding's name, and in one
 *   nothing refers to, never. A destructuring reads what it destructures, so it is a use where it is written.
 * - The calls a binding's initializer runs count where they are written (`const x = answer.done()`), and so does a
 *   function written where a value is expected: an argument, a returned value, an assignment's right side.
 * - A member the sources declare is reached by its own name: `rules.accept` walks `accept`, not the rest of `rules`. A
 *   member of a library's, `steps.forEach`, uses the whole value.
 * - A name whose value is another name, an alias (`const decide = settle`, `{ refuse: rules.refuse }`), is read through
 *   to what that name names; names that lead back to each other stop there, and the call is returned.
 * - A `let`, a parameter and a destructured name may hold another value than their initializer, so no name reads
 *   through one: a call through one is returned, and what a `let` is initialized with counts only through a member's
 *   own name (`spare.jam()`).
 * - A name in a type (`: Spare`, `typeof refuse`) runs nothing and is no use.
 * - A called function is walked at its first call; one only named, after the calls, in the role of the code that names
 *   it.
 *
 * Its limits:
 * - A call is returned when its callee names a field, a method of an interface, an overloaded function, `make()()`,
 *   `fn.bind(this)`, or a function under a cast, which is still walked through its name.
 * - A library's function is not walked, nor the engine's, whose source is `engineFolder` (see engineFolderOf): a
 *   program whose paths map the engine to its source holds the engine among its sources, and the callbacks and
 *   parameters the engine's own bodies call would otherwise be returned by every walk. In a program that holds two
 *   copies of the engine, only the copy of that folder is the engine's.
 * - A parameter's default is not read, and the calls in a class's field initializers count only where a class written
 *   in a walked body is written.
 * - It reads no flow: a branch never taken and code after a return are walked as any other.
 */
export function walkCalls(
  { checker, sources }: Program,
  engineFolder: string,
  start: ts.Node,
  stopAt: (call: ts.CallExpression, through: readonly ts.CallExpression[]) => boolean,
): ts.Node[] {
  const unfollowed: ts.Node[] = [];
  // The bodies walked and the values named, each taken once.
  const walked = new Set<ts.Node>();
  // What the walked code names without calling it, each with the calls that led to the name.
  const named: Array<{ value: ts.Node; through: readonly ts.CallExpression[] }> = [];

  /**
   * What `site` names: the declaration of its name, or the value a const, a property or a field of that name is
   * initialized with (`const finish: Implementation<R> = () => ...`), which its annotation hides from its type; `site`
   * itself when it names nothing, as a function written in place; undefined for the name a declaration declares, which
   * is no use of it. The name of a shorthand property, `{ play }`, names the value it is given. An alias is read
   * through to what its value names; `seen` holds the aliases read so far, so on names that lead back to each other it
   * returns the repeated name, which has no body.
   */
  function targetOf(site: ts.Node, seen: ReadonlySet<ts.Node> = new Set()): ts.Node | undefined {
    const symbol = ts.isShorthandPropertyAssignment(site)
      ? checker.getShorthandAssignmentValueSymbol(site)
      : checker.getSymbolAtLocation(site);
    if (symbol === undefined) {
      return site;
    }
    // An imported name is an alias of the one its module declares.
    const declared = (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol).valueDeclaration;
    if (declared === undefined || ts.getNameOfDeclaration(declared) === site) {
      return undefined;
    }
    // A let, a parameter and a destructured name may hold another value than their initializer: it is not read.
    if (
      !ts.hasOnlyExpressionInitializer(declared) ||
      declared.initializer === undefined ||
      ts.isParameter(declared) ||
      ts.isBindingElement(declared) ||
      (ts.isVariableDeclaration(declared) && (ts.getCombinedNodeFlags(declared) & ts.NodeFlags.Const) === 0)
    ) {
      return declared;
    }
    const { initializer } = declared;
    const isAlias = ts.isIdentifier(initializer) || ts.isPropertyAccessExpression(initializer);
    return isAlias && !seen.has(declared) ? targetOf(initializer, new Set([...seen, declared])) : initializer;
  }

  /** Whether `node` is in the program's own sources and not in the engine's. */
  function isOwn(node: ts.Node): boolean {
    return sources.has(node.getSourceFile()) && folderOf(node) !== engineFolder;
  }

  /**
   * Whether `node` is a type, which runs nothing. An ExpressionWithTypeArguments, which TypeScript counts among the
   * types, is also the value a class extends and an instantiation, `make<T>`: it is read.
   */
  function isType(node: ts.Node): boolean {
    return ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node);
  }

  /** The body of `declaration` when it is a function with one. */
  function bodyOf(declaration: ts.Node | undefined): ts.Node | undefined {
    return ts.isFunctionLike(declaration) && "body" in declaration ? declaration.body : undefined;
  }

  /** Visits `body`, reached through the calls `through`, unless it was walked already: a recursive function is walked once. */
  function walk(body: ts.Node, through: readonly ts.CallExpression[]): void {
    if (!walked.has(body)) {
      walked.add(body);
      visit(body, through);
    }
  }

  /**
   * Walks the body of the function `site` names, reached through the calls `through`, or lists `site` when what it
   * names is in the sources and is no function with a body there. A library's function is skipped, and so is the
   * engine's.
   */
  function enter(site: ts.Node, through: readonly ts.CallExpression[]): void {
    const target = targetOf(site);
    if (target !== undefined && !isOwn(target)) {
      return;
    }
    const body = bodyOf(target);
    if (body === undefined) {
      unfollowed.push(site);
    } else {
      walk(body, through);
    }
  }

  /**
   * Whether `name` only reaches a member of its value that the sources declare, as `rules` and `nested` do in
   * `rules.nested.accept`: the member's own name is then the use.
   */
  function reachesOwnMember(name: ts.Node): boolean {
    const reached = ts.isPropertyAccessExpression(name.parent) && name.parent.name === name ? name.parent : name;
    const access = reached.parent;
    const member =
      ts.isPropertyAccessExpression(access) && access.expression === reached ? targetOf(access.name) : undefined;
    return member !== undefined && isOwn(member);
  }

  /**
   * Notes what `name` names, to be walked after the calls, unless it reaches an own member only (see reachesOwnMember)
   * or was noted already: a function, a class, or the value a const or a property holds, in the program's own sources
   * outside the engine. A `let`, a parameter, a destructured name and a module imported whole name their declaration,
   * which holds no value it reads. Unlike enter, it adds no call to `through` and lists nothing.
   */
  function noteNamed(name: ts.Node, through: readonly ts.CallExpression[]): void {
    const value = targetOf(name);
    if (
      !reachesOwnMember(name) &&
      value !== undefined &&
      !walked.has(value) &&
      isOwn(value) &&
      (ts.isFunctionLike(value) || ts.isClassDeclaration(value) || ts.isExpression(value))
    ) {
      walked.add(value);
      named.push({ value, through });
    }
  }

  /**
   * Walks what `value` holds (see walkCalls), reached through the calls `through`: its body when it is a function, the
   * value a name there names, and what its parts hold, up to a call.
   */
  function walkHeld(value: ts.Node, through: readonly ts.CallExpression[]): void {
    const body = bodyOf(value);
    if (body !== undefined) {
      walk(body, through);
    } else if (ts.isIdentifier(value) || ts.isShorthandPropertyAssignment(value)) {
      noteNamed(value, through);
    } else if (!ts.isCallOrNewExpression(value) && !isType(value)) {
      value.forEachChild((child) => walkHeld(child, through));
    }
  }

  /**
   * Whether `node`, a function or a name written inside a walked body, is part of what a local binding holds: written
   * in the initializer of a variable that declares one name, or in a class, with no call and no other function
   * between them (see walkCalls).
   */
  function isHeld(node: ts.Node): boolean {
    const holder = ts.findAncestor(node.parent, (ancestor) =>
      ts.isFunctionLike(ancestor) || ts.isCallOrNewExpression(ancestor)
        ? "quit"
        : (ts.isVariableDeclaration(ancestor) && ts.isIdentifier(ancestor.name)) || ts.isClassDeclaration(ancestor),
    );
    return holder !== undefined;
  }

  /**
   * Tells `stopAt` every call under `node`, enters each call it does not stop at, and notes what each name there names.
   * A type, a function declaration, and a function or a name a local binding holds (see isHeld) are skipped where they
   * are written: what a binding holds is walked when the walked code names the binding.
   */
  function visit(node: ts.Node, through: readonly ts.CallExpression[]): void {
    const isName = ts.isIdentifier(node) || ts.isShorthandPropertyAssignment(node);
    if (isType(node) || ts.isFunctionDeclaration(node) || ((isName || ts.isFunctionLike(node)) && isHeld(node))) {
      return;
    }
    if (ts.isCallExpression(node) && !stopAt(node, through)) {
      enter(node.expression, [...through, node]);
    }
    if (isName) {
      noteNamed(node, through);
    }
    node.forEachChild((child) => visit(child, through));
  }

  enter(start, []);
  // A function both named and called is read in the role of its call. The loop also takes the names its walks note.
  for (const { value, through } of named) {
    walkHeld(value, through);
  }
  return unfollowed;
}
