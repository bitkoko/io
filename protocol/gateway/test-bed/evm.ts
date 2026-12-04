// The test bed's local Ethereum chain: anvil's clients, its well-known public test accounts, the compiled
// contracts, and the helpers the tests share. Valid on this local chain only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Connection } from "@solana/web3.js";
import { createPublicClient, createTestClient, createWalletClient, http, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { expect } from "vitest";
import { solanaClock } from "@/migration/flow";
import { ETH_DIR } from "./setup";

export const CHAIN_ID = 31337n;
const transport = http(process.env.GATEWAY_TEST_RPC!);
export const client = createPublicClient({ chain: foundry, transport }) as PublicClient;
/** A second provider for the attesters' two-provider rule; the same local chain here. */
export const second = createPublicClient({ chain: foundry, transport }) as PublicClient;
export const anvil = createTestClient({ chain: foundry, mode: "anvil", transport });

// anvil's well-known public test keys, valid on this local chain only.
export const deployer = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"); // the Storefront's owner
export const creator = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
export const holder = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
export const outsider = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
export const wallet = (account: PrivateKeyAccount) => createWalletClient({ account, chain: foundry, transport });

export function artifact(dir: string, file: string, name: string): { abi: Abi; bytecode: Hex } {
  const json = JSON.parse(readFileSync(join(ETH_DIR, dir, file, `${name}.json`), "utf8")) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}
export const ERC721 = artifact("out", "TestERC721.sol", "TestERC721");
export const ERC1155 = artifact("out", "TestERC1155.sol", "TestERC1155");
export const REGISTRY = artifact("out", "TestProxyRegistry.sol", "TestProxyRegistry");
export const STOREFRONT = artifact("out-storefront", "AssetContractShared.sol", "AssetContractShared");
/** The retirement router (GATEWAY-SPEC §3), the contract the app retires through. */
export const ROUTER = artifact("out", "BitkokoRetirementRouter.sol", "BitkokoRetirementRouter");
/** The test bed's retirement deadline: shorter than its claim window (gateway.ts), as the app requires. */
export const RETIRE_DEADLINE_SECONDS = 8;
export const TEMPLATE_URI = "https://example.test/storefront/{id}";

export async function deploy(art: { abi: Abi; bytecode: Hex }, args: unknown[] = []): Promise<Address> {
  const hash = await wallet(deployer).deployContract({ abi: art.abi, bytecode: art.bytecode, args });
  const receipt = await client.waitForTransactionReceipt({ hash });
  return receipt.contractAddress!;
}

export async function send(account: PrivateKeyAccount, address: Address, abi: Abi, functionName: string, args: unknown[]) {
  const hash = await wallet(account).writeContract({ address, abi, functionName, args } as never);
  const receipt = await client.waitForTransactionReceipt({ hash });
  expect(receipt.status).toBe("success");
  return receipt;
}

export const read = <T>(address: Address, abi: Abi, functionName: string, args: unknown[] = []) => client.readContract({ address, abi, functionName, args } as never) as Promise<T>;

const solana = new Connection(process.env.GATEWAY_TEST_SOLANA_RPC!, "confirmed");

/**
 * anvil's finalized block trails the head by two (`--slots-in-an-epoch 1`): mine past it. Then wait for Solana's clock to
 * reach the final block's time, which the Gateway requires of every statement. On the real chains it has long done so (a
 * block is final after about 13 minutes); here a block is final at once, and mining gives each one its own second.
 */
export async function finalize() {
  await anvil.mine({ blocks: 3 });
  const { timestamp } = await client.getBlock({ blockTag: "finalized" });
  for (let i = 0; i < 120; i++) {
    if (BigInt(await solanaClock(solana)) >= timestamp) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("anvil's clock is more than 30 seconds ahead of Solana's: a test moved it and did not put it back.");
}

/** A Shared Storefront token ID: the creator in the top 160 bits, then the index, then the maximum supply. */
export const storefrontId = (creatorAddress: Address, index: bigint, maxSupply: bigint) => (BigInt(creatorAddress) << 96n) | (index << 40n) | maxSupply;
