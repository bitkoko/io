// Prepares the Gateway test bed by hand: npx vite-node protocol/gateway/test-bed/prepare.ts
import { setUpTestBed } from "./setup";

await setUpTestBed();
console.log("Test bed ready: contracts compiled in protocol/gateway/eth/out and out-storefront.");
