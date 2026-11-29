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
 * This is how checkOutcomes and drawStates read code, and these are its limits:
 * - A function written inside a walked body is walked where it is written, whether or not it is ever called.
 * - A function of the sources that a walked body only hands on (`.then(finish)`) or constructs is not walked.
 * - A call is not followed, and is returned, when its callee names a parameter, a field, a method of an interface, an
 *   overloaded function, `make()()`, `fn.bind(this)`, or another function through an alias
 *   (`const refuse = StateResult.rejected`).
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
