import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The attester's tests. The programs have their own (cargo, Foundry); see README.md.
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: { include: ["src/test/**/*.test.ts"] },
});
