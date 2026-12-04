// Proves the test bed's Shared Storefront is the mainnet one: compiles it from its verified source (setup) and
// compares the runtime bytecode with the code deployed on Ethereum, ignoring only the trailing metadata hash
// (which depends on file paths). Read-only. Run: npx vite-node protocol/gateway/test-bed/check-storefront.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, http, type Hex } from "viem";
import { mainnet } from "viem/chains";
import { SHARED_STOREFRONT } from "../../../src/migration/shared-storefront";
import { ETH_DIR, setUpTestBed } from "./setup";

/** Splits off the CBOR metadata: its length is the code's last two bytes. */
function withoutMetadata(code: Hex): Hex {
  const bytes = code.slice(2);
  const length = parseInt(bytes.slice(-4), 16);
  return `0x${bytes.slice(0, bytes.length - (length + 2) * 2)}`;
}

await setUpTestBed();
const local = JSON.parse(readFileSync(join(ETH_DIR, "out-storefront/AssetContractShared.sol/AssetContractShared.json"), "utf8")).deployedBytecode.object as Hex;
const client = createPublicClient({ chain: mainnet, transport: http(process.env.ETH_RPC_URL ?? "https://ethereum-rpc.publicnode.com") });
const deployed = (await client.getCode({ address: SHARED_STOREFRONT }))!;
const same = withoutMetadata(local).toLowerCase() === withoutMetadata(deployed).toLowerCase();
console.log(`Mainnet runtime: ${(deployed.length - 2) / 2} bytes; local: ${(local.length - 2) / 2} bytes. Identical without metadata: ${same}.`);
if (!same) process.exit(1);
