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
 * Walks the function `start` is or names, and every function of the program's own sources that a walked body calls by
 * name, each body once, at the first call that reaches it. `stopAt` is told every call in the walked bodies, with the
 * calls that led to the body it is in, outermost first (none in `start`'s own); it returns true for a call the walk
 * stops at, the check's own (an answer, a factory), which is not followed. Returns what it could not follow to a body
 * in the sources: `start`, or a call's callee.
 *
 * This is how checkOutcomes and drawStates read code. A function written inside a walked body where a value is
 * expected (an argument, a returned value, a property) is walked where it is written. One declared there, or bound to
 * a local name there, is walked only when the walked code calls it or names it (hands it on, returns it, stores it):
 * one that nothing refers to is never walked. One that is only named is walked after the calls, in the role of the code
 * that names it. A const whose value is another name, an alias (`const decide = settle`,
 * `const refuse = StateResult.rejected`), is read through to what that name names; names that lead back to each other
 * stop there, and the call is returned. Its limits:
 * - A function declared outside the walked bodies that a walked body only hands on (`.then(finish)`) or constructs is
 *   not walked.
 * - A method of an object literal or of a class written inside a walked body, and a function bound to a local name
 *   through a cast or parentheses, are walked where they are written, whether or not anything refers to them.
 * - A call is not followed, and is returned, when its callee names a parameter, a field, a method of an interface, an
 *   overloaded function, `make()()`, `fn.bind(this)`, or another name through a `let` or a parameter's default, which
 *   may be replaced.
 * - A call of a library's function is not followed, nor one of the engine's, whose source is `engineFolder` (see
 *   engineFolderOf): a program whose paths map the engine to its source holds the engine among
 *   its sources, and the callbacks and parameters the engine's own bodies call would otherwise be returned by every
 *   walk. In a program that holds two copies of the engine, only the copy of that folder is the engine's.
 */
export function walkCalls(
  { checker, sources }: Program,
  engineFolder: string,
  start: ts.Node,
  stopAt: (call: ts.CallExpression, through: readonly ts.CallExpression[]) => boolean,
): ts.Node[] {
  const unfollowed: ts.Node[] = [];
  const walked = new Set<ts.Node>();
  // The bodies of the functions the walked code names without calling them, each with the calls that led to the name.
  const named: Array<{ body: ts.Node; through: readonly ts.CallExpression[] }> = [];

  /**
   * What `site` names: the declaration of its name, or the function a variable, property or parameter of that name is
   * initialized with (`const finish: Implementation<R> = () => ...`), which its annotation hides from its type; `site`
   * itself when it names nothing, as a function written in place. The name of a shorthand property, `{ play }`, names
   * the value it is given. A const alias is read through to what its value names; `seen` holds the aliases read so far,
   * so on names that lead back to each other it returns the repeated name, which has no body.
   */
  function declarationOf(site: ts.Node, seen: ReadonlySet<ts.Node> = new Set()): ts.Node | undefined {
    const symbol = ts.isShorthandPropertyAssignment(site)
      ? checker.getShorthandAssignmentValueSymbol(site)
      : checker.getSymbolAtLocation(site);
    if (symbol === undefined) {
      return site;
    }
    // An imported name is an alias of the one its module declares.
    const declared = (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol).valueDeclaration;
    if (declared === undefined || !ts.hasOnlyExpressionInitializer(declared) || declared.initializer === undefined) {
      return declared;
    }
    const { initializer } = declared;
    const isConst =
      ts.isVariableDeclaration(declared) && (ts.getCombinedNodeFlags(declared) & ts.NodeFlags.Const) !== 0;
    const isAlias = isConst && (ts.isIdentifier(initializer) || ts.isPropertyAccessExpression(initializer));
    return isAlias && !seen.has(declared) ? declarationOf(initializer, new Set([...seen, declared])) : initializer;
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
    const declaration = declarationOf(site);
    if (
      declaration !== undefined &&
      (!sources.has(declaration.getSourceFile()) || folderOf(declaration) === engineFolder)
    ) {
      return;
    }
    const body = bodyOf(declaration);
    if (body === undefined) {
      unfollowed.push(site);
    } else {
      walk(body, through);
    }
  }

  /**
   * Notes the function `name` names, to be walked after the calls, when that function is written inside a walked body:
   * a name is how such a function leaves the body that writes it. Unlike enter, it adds no call to `through` and lists
   * nothing. A function written elsewhere that is only named stays unwalked, a limit of walkCalls.
   */
  function noteNamed(name: ts.Node, through: readonly ts.CallExpression[]): void {
    const declaration = declarationOf(name);
    const body = bodyOf(declaration);
    if (body !== undefined && ts.findAncestor(declaration, (node) => walked.has(node)) !== undefined) {
      named.push({ body, through });
    }
  }

  /**
   * Tells `stopAt` every call under `node`, enters each call it does not stop at, and notes each function a name there
   * names. A function declaration, or a variable bound to a function, is skipped where it is written: it is walked
   * when the walked code calls it or names it.
   */
  function visit(node: ts.Node, through: readonly ts.CallExpression[]): void {
    if (ts.isFunctionDeclaration(node) || (ts.isVariableDeclaration(node) && ts.isFunctionLike(node.initializer))) {
      return;
    }
    if (ts.isCallExpression(node) && !stopAt(node, through)) {
      enter(node.expression, [...through, node]);
    }
    if (ts.isIdentifier(node) || ts.isShorthandPropertyAssignment(node)) {
      noteNamed(node, through);
    }
    node.forEachChild((child) => visit(child, through));
  }

  enter(start, []);
  // A function both named and called is read in the role of its call. The loop also takes the names its walks note.
  for (const { body, through } of named) {
    walk(body, through);
  }
  return unfollowed;
}
