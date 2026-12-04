// The byte-level encodings of the Gateway specification (docs/GATEWAY-SPEC.md, draft v1, for review):
// - the retirement address v2: where an Ethereum original is sent, committing to the destination, the purpose,
//   the Solana recipient and the source token;
// - the balance statement v1: the only thing attesters sign, an Ethereum fact about one address at one block;
// - the metadata leaf v1 and its Merkle tree: a creator's fixed, append-only approval of a successor's metadata.
// The test values in the spec and in src/test/gateway-encoding.test.ts were computed independently in Python.
// No network access here.
import { bytesToHex, concat, getAddress, hexToBytes, numberToBytes, sha256, stringToBytes, type Address, type Hex } from "viem";

export const RETIRE_V2_TAG = "bitkoko-retire-v2";
export const BALANCE_V1_TAG = "bitkoko-eth-balance-v1";
export const METADATA_V1_TAG = "bitkoko-metadata-v1";

export type SourceStandard = "ERC-721" | "ERC-1155";
const STANDARD_BYTE: Record<SourceStandard, number> = { "ERC-721": 1, "ERC-1155": 2 };
const PURPOSE_BYTE = { migrate: 1, reward: 2 } as const;
const U64_MAX = (1n << 64n) - 1n;

export interface Destination {
  /** The Solana cluster's genesis hash, 32 bytes. */
  genesisHash: Uint8Array;
  /** The Gateway program ID, 32 bytes. */
  gatewayProgram: Uint8Array;
}

export interface Purpose {
  kind: keyof typeof PURPOSE_BYTE;
  /** migrate: the Route account; reward: the remote offer account (unique per Bins deployment, offer and revision). */
  target: Uint8Array;
}

export interface SourceToken {
  chainId: bigint;
  contract: Address;
  standard: SourceStandard;
  tokenId: bigint;
}

function bytes32(value: Uint8Array, what: string): Uint8Array {
  if (value.length !== 32) throw new Error(`${what} must be 32 bytes, not ${value.length}.`);
  return value;
}
const u64 = (value: bigint, what: string) => {
  if (value < 0n || value > U64_MAX) throw new Error(`${what} does not fit in 64 bits.`);
  return numberToBytes(value, { size: 8 });
};
const u256 = (value: bigint, what: string) => {
  if (value < 0n || value >= 1n << 256n) throw new Error(`${what} does not fit in 256 bits.`);
  return numberToBytes(value, { size: 32 });
};
const address20 = (value: Address) => hexToBytes(getAddress(value));

function sourceBytes(source: SourceToken): Uint8Array {
  return concat([u64(source.chainId, "The chain ID"), address20(source.contract), Uint8Array.of(STANDARD_BYTE[source.standard]), u256(source.tokenId, "The token ID")]);
}

/** sha256("bitkoko-retire-v2" | genesis | gateway | purpose kind | target | recipient | chain | contract | standard | token)[0..20]. */
export function retirementAddressV2(destination: Destination, purpose: Purpose, recipient: Uint8Array, source: SourceToken): Address {
  const preimage = concat([
    stringToBytes(RETIRE_V2_TAG),
    bytes32(destination.genesisHash, "The genesis hash"),
    bytes32(destination.gatewayProgram, "The Gateway program ID"),
    Uint8Array.of(PURPOSE_BYTE[purpose.kind]),
    bytes32(purpose.target, "The purpose's target account"),
    bytes32(recipient, "The Solana recipient"),
    sourceBytes(source),
  ]);
  return getAddress(bytesToHex(hexToBytes(sha256(preimage)).slice(0, 20)));
}

/** "At block `blockNumber` (hash, time), `holder` held `quantity` of the token." For ERC-721, quantity is 1 or 0. */
export interface BalanceStatement extends SourceToken {
  holder: Address;
  quantity: bigint;
  blockNumber: bigint;
  blockHash: Hex;
  blockTimestamp: bigint;
  /** The next block's time, stated only to show `blockNumber` is the last block at or before a deadline; 0 otherwise. */
  nextBlockTimestamp: bigint;
}

export function balanceStatementBytes(s: BalanceStatement): Uint8Array {
  const blockHash = hexToBytes(s.blockHash);
  return concat([
    stringToBytes(BALANCE_V1_TAG),
    sourceBytes(s),
    address20(s.holder),
    u64(s.quantity, "The quantity"),
    u64(s.blockNumber, "The block number"),
    bytes32(blockHash, "The block hash"),
    u64(s.blockTimestamp, "The block time"),
    u64(s.nextBlockTimestamp, "The next block's time"),
  ]);
}

/** What each attester signs with ed25519: sha256 of the statement's bytes. */
export const balanceStatementDigest = (s: BalanceStatement): Hex => sha256(balanceStatementBytes(s));

export interface MetadataLeaf {
  /** The Route account, 32 bytes. */
  route: Uint8Array;
  source: SourceToken;
  name: string;
  uri: string;
  /** sha256 of the metadata JSON stored at `uri`, 32 bytes. */
  contentHash: Uint8Array;
}

export function metadataLeafBytes(leaf: MetadataLeaf): Uint8Array {
  return concat([
    stringToBytes(METADATA_V1_TAG),
    bytes32(leaf.route, "The route"),
    sourceBytes(leaf.source),
    hexToBytes(sha256(stringToBytes(leaf.name))),
    hexToBytes(sha256(stringToBytes(leaf.uri))),
    bytes32(leaf.contentHash, "The content hash"),
  ]);
}

/** Leaves and inner nodes are hashed with different prefixes (0x00, 0x01), so one can never pass for the other. */
export const metadataLeafHash = (leaf: MetadataLeaf): Uint8Array => hexToBytes(sha256(concat([Uint8Array.of(0), metadataLeafBytes(leaf)])));

function compare(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < 32; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** An inner node: sha256(0x01 | the smaller child | the larger child). Sorting means a proof needs no left/right flags. */
export function merkleParent(a: Uint8Array, b: Uint8Array): Uint8Array {
  const [lo, hi] = compare(a, b) <= 0 ? [a, b] : [b, a];
  return hexToBytes(sha256(concat([Uint8Array.of(1), lo, hi])));
}

/** The root over leaf hashes; an odd node at a level is carried up unchanged. */
export function merkleRoot(leaves: Uint8Array[]): Uint8Array {
  if (leaves.length === 0) throw new Error("A metadata set needs at least one leaf.");
  let level = leaves;
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? merkleParent(level[i], level[i + 1]) : level[i]);
    level = next;
  }
  return level[0];
}

export function merkleProof(leaves: Uint8Array[], index: number): Uint8Array[] {
  const proof: Uint8Array[] = [];
  let level = leaves;
  let at = index;
  while (level.length > 1) {
    const sibling = at % 2 === 0 ? at + 1 : at - 1;
    if (sibling < level.length) proof.push(level[sibling]);
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? merkleParent(level[i], level[i + 1]) : level[i]);
    level = next;
    at = Math.floor(at / 2);
  }
  return proof;
}

export function verifyMerkleProof(leaf: Uint8Array, proof: Uint8Array[], root: Uint8Array): boolean {
  return compare(proof.reduce((node, sibling) => merkleParent(node, sibling), leaf), root) === 0;
}
