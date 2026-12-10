/**
 * The TypeScript program the checks that read code build, and where they find the engine's code in it. Its walk of
 * the code is walk-calls.ts.
 * - own sources: the program's files except declaration files and those of packages (found through node_modules).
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

/**
 * A compiled program: its type checker, and its own sources (see compile). The engine's folder is not kept here: the
 * sources may import the engine by any path (the engine's own examples import its source by a relative one), so only
 * a call the checker resolves to the engine gives its folder (see engineFolderOf).
 */
export type Program = { checker: ts.TypeChecker; sources: Set<ts.SourceFile> };

/** The program of the files `tsconfig` names, test files left out. Throws when the program does not compile. */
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
export function folderOf(node: ts.Node): string {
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
