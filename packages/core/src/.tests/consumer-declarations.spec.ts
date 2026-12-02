import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

describe("a product's declarations", () => {
  // A product that emits declarations writes out the type of each of its exports, and can name a type of this
  // package only through the entry: package.json's `exports` gives it no other module. Compiled against the installed
  // package, a type the entry does not export fails the product's build (TS2883). consumer.ts declares its handlers in
  // defineFlow, options-handlers-consumer.ts the older way, in its variants' options.
  it.each([
    "consumer.ts",
    "options-handlers-consumer.ts",
  ])("name the package's types through the entry alone: %s", (name) => {
    const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
    const fixture = join(repo, "src/.tests/fixtures", name);
    const config = ts.readConfigFile(join(repo, "tsconfig.json"), ts.sys.readFile);
    const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, repo);
    // Without its map, the declaration file is all the emit writes.
    const emitOnly = { noEmit: false, emitDeclarationOnly: true, declarationMap: false };
    const program = ts.createProgram([fixture], { ...options, ...emitOnly });
    const source = program.getSourceFile(fixture);

    let declarations = "";
    program.emit(source, (_name, text) => {
      declarations = text;
    });

    // A key or a type that no module exports cannot be written at all (TS4023).
    const diagnostics = ts.getPreEmitDiagnostics(program, source);
    expect(diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, " "))).toEqual([]);
    // Here the fixture reaches the package's modules as files of its own project, so the compiler names a type the
    // entry does not export by its module's path, where a product's compiler fails.
    const modules = [...declarations.matchAll(/(?:from |import\()"([^"]+)"/g)].map((match) => match[1]);
    expect([...new Set(modules)]).toEqual(["../.."]);
  }, 60_000); // A program over the package's sources takes the compiler a few seconds.
});
