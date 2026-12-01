import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

describe("the package's source, as a product compiles it", () => {
  // The package is published as TypeScript source (package.json, `exports`), so a product's compiler checks every
  // module the entry reaches with the product's own options: skipLibCheck covers declaration files only. The
  // repository's own tsconfig sets neither option. The scripts the package also holds are run, never imported.
  it("type-checks under noUncheckedIndexedAccess and noImplicitOverride", () => {
    const tools = join(dirname(fileURLToPath(import.meta.url)), "../..");
    const config = ts.readConfigFile(join(tools, "tsconfig.json"), ts.sys.readFile);
    const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, tools);
    const program = ts.createProgram([join(tools, "src/index.ts")], {
      ...options,
      // The source names globals of the platform it runs on (AbortSignal, performance), which a product declares by its
      // own `lib` or `types`: here Node's, which the specs' imports bring into the package's own type check.
      types: ["node"],
      noUncheckedIndexedAccess: true,
      noImplicitOverride: true,
    });

    // The program reads the engine's source too (tsconfig.json, `paths`). A product reaches the engine as built
    // declarations, which it does not check, so only this package's own files count.
    const own = ts
      .getPreEmitDiagnostics(program)
      .filter(
        (diagnostic) => diagnostic.file !== undefined && !relative(tools, diagnostic.file.fileName).startsWith(".."),
      )
      .map((diagnostic) => {
        const file = diagnostic.file as ts.SourceFile;
        const line = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1;
        const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
        return `${relative(tools, file.fileName)}:${line} ${message}`;
      });

    expect(own).toEqual([]);
    // The entry reaches the modules: a program that read none would report nothing.
    expect(program.getSourceFile(join(tools, "src/walk.ts"))).toBeDefined();
  });
});
