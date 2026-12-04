// The Gateway specification's encodings (docs/GATEWAY-SPEC.md). The expected values were computed independently
// with Python's hashlib from the byte layouts in the spec, so a change to either side shows up here.
import { bytesToHex, hexToBytes, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import {
  balanceStatementBytes,
  balanceStatementDigest,
  merkleParent,
  merkleProof,
  merkleRoot,
  metadataLeafBytes,
  metadataLeafHash,
  retirementAddressV2,
  verifyMerkleProof,
  type BalanceStatement,
  type Destination,
  type SourceToken,
} from "@/migration/gateway-encoding";
import { SHARED_STOREFRONT } from "@/migration/shared-storefront";
import { sha256 } from "viem";

// Devnet's genesis hash (EtWTRABZ…), decoded from base58.
const DEVNET_GENESIS = hexToBytes("0xce59db5080fc2c6d3bcf7ca90712d3c2e5e6c28f27f0dfbb9953bdb0894c03ab");
const destination: Destination = { genesisHash: DEVNET_GENESIS, gatewayProgram: new Uint8Array(32).fill(0x11) };
const target = new Uint8Array(32).fill(0x22);
const recipient = Uint8Array.from({ length: 32 }, (_, i) => i);
/** Five real token IDs on the Shared Storefront (AZAT #1 to #5); the specification's test values (§10) use the second. */
const TOKEN_IDS = [
  70054823677304424930223980886340731152977776370213498928175479086940963209217n,
  70054823677304424930223980886340731152977776370213498928175479088040474836993n,
  70054823677304424930223980886340731152977776370213498928175479089139986464769n,
  70054823677304424930223980886340731152977776370213498928175479090239498092545n,
  70054823677304424930223980886340731152977776370213498928175479091339009720321n,
];
const source: SourceToken = { chainId: 1n, contract: SHARED_STOREFRONT, standard: "ERC-1155", tokenId: TOKEN_IDS[1] };

describe("the retirement address v2", () => {
  it("matches the independently computed values for a migration and a reward", () => {
    expect(retirementAddressV2(destination, { kind: "migrate", target }, recipient, source).toLowerCase()).toBe("0x459a13b3a71875cbbe10c6cd4a6e7a1d38b3cf11");
    expect(retirementAddressV2(destination, { kind: "reward", target }, recipient, source).toLowerCase()).toBe("0x70eec415f0d6234866c9197ec5e12cbd26526d0c");
  });

  it("changes with every field it commits to", () => {
    const base = retirementAddressV2(destination, { kind: "migrate", target }, recipient, source);
    const other = new Uint8Array(32).fill(0x33);
    const variants = [
      retirementAddressV2({ ...destination, genesisHash: other }, { kind: "migrate", target }, recipient, source),
      retirementAddressV2({ ...destination, gatewayProgram: other }, { kind: "migrate", target }, recipient, source),
      retirementAddressV2(destination, { kind: "migrate", target: other }, recipient, source),
      retirementAddressV2(destination, { kind: "migrate", target }, other, source),
      retirementAddressV2(destination, { kind: "migrate", target }, recipient, { ...source, chainId: 11155111n }),
      retirementAddressV2(destination, { kind: "migrate", target }, recipient, { ...source, standard: "ERC-721" }),
      retirementAddressV2(destination, { kind: "migrate", target }, recipient, { ...source, tokenId: TOKEN_IDS[2] }),
      retirementAddressV2(destination, { kind: "migrate", target }, recipient, { ...source, contract: "0x1111111111111111111111111111111111111111" }),
    ];
    expect(new Set([base, ...variants]).size).toBe(variants.length + 1);
  });

  it("refuses inputs of the wrong size", () => {
    expect(() => retirementAddressV2({ ...destination, genesisHash: new Uint8Array(31) }, { kind: "migrate", target }, recipient, source)).toThrow("32 bytes");
    expect(() => retirementAddressV2(destination, { kind: "migrate", target }, new Uint8Array(20), source)).toThrow("The Solana recipient must be 32 bytes");
    expect(() => retirementAddressV2(destination, { kind: "migrate", target }, recipient, { ...source, chainId: 1n << 64n })).toThrow("64 bits");
  });
});

describe("the balance statement v1", () => {
  const statement: BalanceStatement = {
    ...source,
    holder: "0x459a13b3a71875cbbe10c6cd4a6e7a1d38b3cf11",
    quantity: 1n,
    blockNumber: 26_435_049n,
    blockHash: `0x${"ab".repeat(32)}` as Hex,
    blockTimestamp: 1_794_921_923n,
    nextBlockTimestamp: 0n,
  };

  it("is 167 bytes and its digest matches the independently computed value", () => {
    expect(balanceStatementBytes(statement).length).toBe(167);
    expect(balanceStatementDigest(statement)).toBe("0xbb87a71d3f3fc64d79d8df1e29d35d89774ef19bd477f33c30c79914519dbad6");
  });

  it("changes digest with the quantity, the block, and the next block's time", () => {
    const digests = [
      balanceStatementDigest(statement),
      balanceStatementDigest({ ...statement, quantity: 0n }),
      balanceStatementDigest({ ...statement, blockNumber: 26_435_050n }),
      balanceStatementDigest({ ...statement, nextBlockTimestamp: 1_794_921_935n }),
    ];
    expect(new Set(digests).size).toBe(4);
  });
});

describe("the metadata leaf v1 and its Merkle tree", () => {
  const leaf = { route: target, source, name: "AZAT #2", uri: "https://arweave.net/example", contentHash: new Uint8Array(32).fill(0xcd) };

  it("is 208 bytes, hashes with a 0x00 prefix, and its root with a sibling matches the independently computed value", () => {
    expect(metadataLeafBytes(leaf).length).toBe(208);
    const hash = metadataLeafHash(leaf);
    expect(bytesToHex(hash)).toBe("0x2c5a9ccc513bae2c0c5280a52b8a33763adf09fc35b7aa3b6680fa137ea64984");
    const other = hexToBytes(sha256(new Uint8Array([0, ...new TextEncoder().encode("other")])));
    expect(bytesToHex(other)).toBe("0x20127871bb98506fcb2eb26ab0f726a97fd0407c0314098a4418e31f40ab74a6");
    expect(bytesToHex(merkleRoot([hash, other]))).toBe("0x5550a78356ba4aad308c2672559d685b2e35262aa2c86d5dad1c29aebb462d57");
    expect(merkleParent(hash, other)).toEqual(merkleParent(other, hash));
  });

  it("proves every leaf of an uneven set, and refuses a changed name or a leaf from another set", () => {
    const leaves = TOKEN_IDS.map((tokenId, i) => metadataLeafHash({ ...leaf, source: { ...source, tokenId }, name: `AZAT #${i + 1}` }));
    const root = merkleRoot(leaves);
    leaves.forEach((l, i) => expect(verifyMerkleProof(l, merkleProof(leaves, i), root)).toBe(true));
    const forged = metadataLeafHash({ ...leaf, source: { ...source, tokenId: TOKEN_IDS[0] }, name: "AZAT #1 (forged)" });
    expect(verifyMerkleProof(forged, merkleProof(leaves, 0), root)).toBe(false);
    expect(verifyMerkleProof(leaves[0], merkleProof(leaves, 0), merkleRoot(leaves.slice(1)))).toBe(false);
    expect(() => merkleRoot([])).toThrow("at least one leaf");
  });
});
