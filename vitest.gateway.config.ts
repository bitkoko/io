import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The Gateway's end-to-end tests: the contracts on a local Ethereum chain, the program on a local Solana validator.
// The global setup compiles the contracts and starts both; see README.md for what it needs. Run: npm run test:gateway
export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
    dedupe: ["@solana/web3.js", "@coral-xyz/anchor", "@metaplex-foundation/mpl-core", "@metaplex-foundation/umi"],
  },
  test: {
    include: ["protocol/gateway/test-bed/**/*.gateway.test.ts"],
    globalSetup: ["protocol/gateway/test-bed/global-setup.ts"],
    testTimeout: 60_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
});
