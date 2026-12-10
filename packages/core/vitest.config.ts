import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // The docs' code blocks import @state-flow/tools, whose source imports the engine by its package name: that must
      // be the source the blocks run on, since dist may not exist and a second copy of the engine would not know their
      // flows.
      "@state-flow/core": fileURLToPath(new URL("src/index.ts", import.meta.url)),
    },
  },
  test: {
    include: ["src/**/.tests/*.spec.ts"],
    exclude: ["lib-cjs/**", "lib-esm/**", "types/**"],
    environment: "node",
  },
  benchmark: {
    include: ["src/**/.tests/*.bench.ts"],
  },
});
