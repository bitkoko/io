// OpenSea's Shared Storefront (AssetContractShared, Ethereum mainnet): the ERC-1155 contract the AZAT pieces sit
// on. What is encoded here was read from its verified source (Blockscout, compiler 0.5.17):
// - a token ID packs the creator (top 160 bits), an index (56 bits) and the maximum supply (low 40 bits);
// - tokens are lazy-minted: `balanceOf(creator, id)` counts the supply not yet minted, `totalSupply(id)` only
//   what was minted;
// - a mint emits TransferSingle with `from` = the token's creator, not the zero address, so every mint of a
//   creator's token is found by filtering transfer logs on that creator;
// - `creator(id)` can be reassigned (`setCreator`); zero means the creator encoded in the ID;
// - there is no public burn, and transfers to the zero address are refused, so an original leaves circulation
//   only by being sent to an address nobody controls;
// - a token's total supply never goes down (SUPPLY_NEVER_DECREASES), so a supply of zero today means no copy was
//   ever minted.
// No network access here: this runs in the browser and in tests.
import { parseAbi, type Address, type Hex } from "viem";

export const SHARED_STOREFRONT: Address = "0x495f947276749Ce646f68AC8c248420045cb7b5e";
/** The block that created the contract (tx 0x7d0512fa…, 2020-12-02). No mint can be older. */
export const SHARED_STOREFRONT_CREATED_AT = 11_374_506n;
export const TRANSFER_SINGLE: Hex = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
export const TRANSFER_BATCH: Hex = "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";
/** The conventional address nobody holds a key for. Where an original is sent to leave circulation. */
export const DEAD_ADDRESS: Address = "0x000000000000000000000000000000000000dEaD";

export const STOREFRONT_ABI = parseAbi([
  "function totalSupply(uint256 id) view returns (uint256)",
  "function balanceOf(address owner, uint256 id) view returns (uint256)",
  "function uri(uint256 id) view returns (string)",
  "function creator(uint256 id) view returns (address)",
  "event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)",
  "event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)",
]);

export interface StorefrontId {
  creator: Address;
  index: bigint;
  maxSupply: bigint;
}

export function decodeStorefrontId(id: bigint): StorefrontId {
  const creatorBits = id >> 96n;
  return {
    creator: `0x${creatorBits.toString(16).padStart(40, "0")}` as Address,
    index: (id >> 40n) & ((1n << 56n) - 1n),
    maxSupply: id & ((1n << 40n) - 1n),
  };
}

/**
 * Why a total supply of zero proves a token was never minted on this contract. Checked in the verified source
 * (Blockscout, AssetContractShared, solc 0.5.17) on 2026-11-17: `_supply[id]` is written only by `_mint` and
 * `_batchMint`, both with `.add`; `_burn` and `_batchBurn` exist in a base contract and nothing calls them; there is
 * no delegatecall, upgrade or selfdestruct. So the supply can only grow.
 */
export const SUPPLY_NEVER_DECREASES = {
  holds: true,
  basis:
    "Verified source (Blockscout, AssetContractShared, solc 0.5.17): _supply[id] is written only by _mint and _batchMint, both with .add; _burn and _batchBurn are never called; no delegatecall, upgrade or selfdestruct.",
  source: "https://eth.blockscout.com/address/0x495f947276749Ce646f68AC8c248420045cb7b5e?tab=contract",
} as const;

export const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
