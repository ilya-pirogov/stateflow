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
 * The program of the files `tsconfig` names, test files left out, and its own sources: its files but declaration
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

/** The folder of the file `node` is in, as the program names it: TypeScript writes every path with "/". */
function folderOf(node: ts.Node): string {
  const file = node.getSourceFile().fileName;
  return file.slice(0, file.lastIndexOf("/"));
}

/**
 * Walks the function `start` is or names, and every function of the program's own sources that a walked body calls by
 * name, each body once, at the first call that reaches it. `stopAt` is told every call in the walked bodies, those in
 * functions written inside them included, whether or not such a function is ever called, with the calls that led to
 * the body it is in, outermost first (none in `start`'s own); it returns true for a call the walk stops at, the check's
 * own (an answer, a factory), which is not followed. A call of a library's function is not followed either, nor one of
 * the engine's: `engineCall` is any call of an engine function that the checker resolves, and the folder of the file
 * that declares that function is the engine's source. Returns what it could not follow to a body in the sources:
 * `start`, or a call's callee, that names a parameter, a field, a method of an interface, an overloaded function,
 * `make()()` or `fn.bind(this)`. What a walked body only hands on (`.then(finish)`) or constructs is not walked.
 */
export function walkCalls(
  { checker, sources }: Program,
  engineCall: ts.CallExpression,
  start: ts.Node,
  stopAt: (call: ts.CallExpression, through: readonly ts.CallExpression[]) => boolean,
): ts.Node[] {
  const unfollowed: ts.Node[] = [];
  const walked = new Set<ts.Node>();
  const engineFolder = folderOf(checker.getResolvedSignature(engineCall)?.declaration as ts.Node);

  /**
   * What `site` names: the declaration of its name, or the function a variable, property or parameter of that name is
   * initialized with (`const finish: Implementation<R> = () => ...`), which its annotation hides from its type; `site`
   * itself when it names nothing, as a function written in place. The name of a shorthand property, `{ play }`, names
   * the value it is given.
   */
  function declarationOf(site: ts.Node): ts.Node | undefined {
    const symbol = ts.isShorthandPropertyAssignment(site)
      ? checker.getShorthandAssignmentValueSymbol(site)
      : checker.getSymbolAtLocation(site);
    if (symbol === undefined) {
      return site;
    }
    // An imported name is an alias of the one its module declares.
    const declared = (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol).valueDeclaration;
    return declared !== undefined && ts.hasOnlyExpressionInitializer(declared) && declared.initializer !== undefined
      ? declared.initializer
      : declared;
  }

  /**
   * Visits the body of the function `site` names, reached through the calls `through`, or lists `site` when what it
   * names is in the sources and is no function with a body there. A library's function is skipped, and so is the
   * engine's: a program whose paths map the engine to its source holds the engine among its sources, and the callbacks
   * and parameters the engine's own bodies call would otherwise be listed as not followed in every walk.
   */
  function enter(site: ts.Node, through: readonly ts.CallExpression[]): void {
    const declaration = declarationOf(site);
    if (
      declaration !== undefined &&
      (!sources.has(declaration.getSourceFile()) || folderOf(declaration) === engineFolder)
    ) {
      return;
    }
    const body =
      declaration !== undefined && ts.isFunctionLike(declaration) && "body" in declaration
        ? declaration.body
        : undefined;
    if (body === undefined) {
      unfollowed.push(site);
    } else if (!walked.has(body)) {
      // A recursive function is walked once.
      walked.add(body);
      visit(body, through);
    }
  }

  /** Tells `stopAt` every call under `node`, its nested functions included, and enters each call it does not stop at. */
  function visit(node: ts.Node, through: readonly ts.CallExpression[]): void {
    if (ts.isCallExpression(node) && !stopAt(node, through)) {
      enter(node.expression, [...through, node]);
    }
    node.forEachChild((child) => visit(child, through));
  }

  enter(start, []);
  return unfollowed;
}
