// Minting a Shared Storefront token before it is retired (Codex review of 31012d2, C1).
//
// On OpenSea's Shared Storefront a creator "holds" every copy of their token they have not minted yet: `balanceOf`
// counts them, and `safeTransferFrom` mints the missing ones inside the transfer, as `mint(to, id, missing, data)`
// with the transfer's own data. The Storefront's `_mint` stores any data longer than one byte as the token's URI. A
// retirement carries the router's destination and deadline as its data, so a transfer that mints would replace the
// token's metadata link with them. So the app never lets a retirement mint: the creator first mints the missing
// copies into their own wallet with empty data (the URI is left as it is), and the retirement then moves copies that
// already exist, a path that never writes the URI. It mints the whole rest of the edition, not only the copies to retire:
// with nothing left to mint, a retirement can never mint, even if a copy leaves the wallet after the app's last check
// (C2). Proven against the Storefront compiled from its verified source (protocol/gateway/test-bed/router.gateway.test.ts,
// creator-gate.gateway.test.ts).
import { encodeFunctionData, getAddress, parseAbi, type Address } from "viem";
import type { DeploymentRoute, MigrationDeployment } from "./deployment";
import type { EthReader, EvmTransactionRequest } from "./flow";
import { STOREFRONT_ABI } from "./shared-storefront";

const MINT_ABI = parseAbi([
  // Not overridden by the Storefront: it reads the minted balance, the one `safeTransferFrom` compares with.
  "function balanceOfBatch(address[] owners, uint256[] ids) view returns (uint256[])",
  "function mint(address to, uint256 id, uint256 quantity, bytes data)",
]);

/**
 * What `holder` holds of `tokenId` already minted: on the Storefront `balanceOf` adds a creator's unminted supply. What a
 * retirement address holds is always read this way, here and by the attesters (GATEWAY-SPEC §4): a creator can hand
 * their role to any address, and `balanceOf` would then count copies there that never existed (Grok review, E1).
 */
export async function mintedBalance(eth: EthReader, contract: Address, holder: Address, tokenId: bigint, blockNumber?: bigint): Promise<bigint> {
  const [balance] = await eth.readContract({ address: contract, abi: MINT_ABI, functionName: "balanceOfBatch", args: [[holder], [tokenId]], blockNumber });
  return balance;
}

/** How many of `quantity` copies a transfer from `holder` would mint inside itself: 0 when they all exist already. */
export async function unmintedShortfall(eth: EthReader, contract: Address, holder: Address, tokenId: bigint, quantity: bigint): Promise<bigint> {
  const minted = await mintedBalance(eth, contract, holder, tokenId);
  return quantity > minted ? quantity - minted : 0n;
}

/**
 * How many copies a transfer from `holder` could still mint inside itself: the rest of the edition when `holder` is
 * its creator (or the creator's proxy), else 0. The app retires only when this is 0 (Codex re-review of c791668, C2):
 * a check made before signing goes stale if a copy leaves the wallet before the retirement lands, and with capacity
 * left the Storefront would then mint the gap with the router's data as the URI. With none left, that mint exceeds the
 * supply and the whole retirement reverts, so the URI cannot change.
 */
export async function mintCapacity(eth: EthReader, contract: Address, holder: Address, tokenId: bigint): Promise<bigint> {
  const [counted, minted] = await Promise.all([
    eth.readContract({ address: contract, abi: STOREFRONT_ABI, functionName: "balanceOf", args: [holder, tokenId] }),
    mintedBalance(eth, contract, holder, tokenId),
  ]);
  return counted > minted ? counted - minted : 0n;
}

/** The creator mints `amount` copies into their own wallet with empty data, which leaves the token's URI as it is. */
export function mintFirstTransaction(d: MigrationDeployment, route: DeploymentRoute, holder: Address, tokenId: bigint, amount: bigint): EvmTransactionRequest {
  return {
    chainId: BigInt(d.ethereum.chainId),
    from: getAddress(holder),
    to: route.contract,
    data: encodeFunctionData({ abi: MINT_ABI, functionName: "mint", args: [getAddress(holder), tokenId, amount, "0x"] }),
    value: 0n,
  };
}

/** The token's metadata link as the Storefront serves it now. */
export const storefrontUri = (eth: EthReader, contract: Address, tokenId: bigint): Promise<string> =>
  eth.readContract({ address: contract, abi: STOREFRONT_ABI, functionName: "uri", args: [tokenId] });
