import { ed25519 } from "@noble/curves/ed25519";
import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { getAddress, hexToBytes } from "viem";
import { describe, expect, it } from "vitest";
import { signStatement } from "@/migration/attester";
import { balanceStatementDigest, type BalanceStatement } from "@/migration/gateway-encoding";
import {
  attesterSignaturesInstruction,
  claimInstructions,
  gatewayAddresses,
  gatewayProgram,
  GATEWAY_PROGRAM_ID,
  recordStatementInstructions,
  routeAuthorizationMessage,
  type RouteAuthorization,
} from "@/migration/gateway-program";

const key = (n: number) => new PublicKey(new Uint8Array(32).fill(n));
const authorization: RouteAuthorization = {
  chainId: 1n,
  contract: "0x495f947276749ce646f68ac8c248420045cb7b5e",
  creator: "0x9ae1a004b11a0c7f605056ee2bbcc8e560419f96",
  genesisHash: new PublicKey("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG").toBytes(),
  gateway: GATEWAY_PROGRAM_ID,
  collection: key(1),
  collectionAuthority: key(2),
  collectionName: "AZAT",
  collectionUri: "https://arweave.net/collection",
  collectionMetadataSha256: new Uint8Array(32).fill(0xcd),
  royalties: { basisPoints: 500, wallet: key(2) },
  route: key(3),
  metadataAuthority: key(4),
  nonce: 7n,
};

describe("the route authorization (GATEWAY-SPEC §6)", () => {
  it("is the spec's fifteen lines, with checksummed addresses and base58 keys", () => {
    const lines = routeAuthorizationMessage(authorization).split("\n");
    expect(lines).toHaveLength(15);
    expect(lines.slice(0, 5)).toEqual([
      "Bitkoko Gateway route authorization v2",
      "Source chain: 1",
      "Contract: 0x495f947276749Ce646f68AC8c248420045cb7b5e",
      `Creator: ${getAddress(authorization.creator)}`, // EIP-55, as the program writes it
      "Solana cluster: EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    ]);
    expect(lines.slice(10)).toEqual([
      `Collection metadata sha256: ${"cd".repeat(32)}`,
      `Royalties: 500 to ${key(2).toBase58()}`,
      `Collection update authority, until sealed: ${key(3).toBase58()}`,
      `Metadata authority: ${key(4).toBase58()}`,
      "Nonce: 7",
    ]);
    expect(routeAuthorizationMessage({ ...authorization, royalties: null })).toContain("\nRoyalties: none\n");
  });

  it("refuses a collection name or URI that would add a line", () => {
    for (const name of ["AZAT\nRoyalties: none", "AZAT\r", "AZAT ", "AZAT\u0085"]) {
      expect(() => routeAuthorizationMessage({ ...authorization, collectionName: name })).toThrow("line break");
    }
    expect(() => routeAuthorizationMessage({ ...authorization, collectionUri: "https://a\n" })).toThrow("line break");
  });
});

describe("the attesters' ed25519 instruction", () => {
  it("carries every signature over one digest, with all offsets inside itself, and each one verifies", () => {
    const digest = new Uint8Array(32).fill(9);
    const keys = [ed25519.utils.randomPrivateKey(), ed25519.utils.randomPrivateKey()];
    const signatures = keys.map((k) => ({ publicKey: ed25519.getPublicKey(k), signature: ed25519.sign(digest, k) }));
    const data = new Uint8Array(attesterSignaturesInstruction(digest, signatures).data);
    const view = new DataView(data.buffer);
    expect(data[0]).toBe(2);
    for (let i = 0; i < 2; i++) {
      const [sig, sigIx, pk, pkIx, msg, msgLen, msgIx] = Array.from({ length: 7 }, (_, j) => view.getUint16(2 + i * 14 + j * 2, true));
      expect([sigIx, pkIx, msgIx, msgLen]).toEqual([0xffff, 0xffff, 0xffff, 32]);
      expect(ed25519.verify(data.slice(sig, sig + 64), data.slice(msg, msg + 32), data.slice(pk, pk + 32))).toBe(true);
      expect(data.slice(pk, pk + 32)).toEqual(signatures[i].publicKey);
    }
  });
});

describe("addresses and transaction sizes (§5)", () => {
  const program = gatewayProgram(new Connection("http://127.0.0.1:1"));
  const statement: BalanceStatement = {
    chainId: 1n,
    contract: "0x495f947276749Ce646f68AC8c248420045cb7b5e",
    standard: "ERC-1155",
    tokenId: 70054823677304424930223980886340731152977776370213498928175479088040474836993n,
    holder: "0x459a13b3a71875cbbe10c6cd4a6e7a1d38b3cf11",
    quantity: 10n,
    blockNumber: 26_435_049n,
    blockHash: `0x${"ab".repeat(32)}`,
    blockTimestamp: 1_794_921_923n,
    nextBlockTimestamp: 0n,
  };
  const payer = Keypair.generate().publicKey;
  const size = (ixs: TransactionInstruction[]) => {
    try {
      return 1 + 64 + new Transaction({ feePayer: payer, recentBlockhash: PublicKey.default.toBase58() }).add(...ixs).serializeMessage().length;
    } catch {
      return Infinity; // web3.js refuses to build a message past Solana's limit
    }
  };
  const LIMIT = 1232;

  it("derives each successor's address from its retirement address and copy number alone", () => {
    const at = gatewayAddresses();
    expect(at.successor(statement.holder, 1n).equals(at.successor(statement.holder, 1n))).toBe(true);
    expect(at.successor(statement.holder, 1n).equals(at.successor(statement.holder, 2n))).toBe(false);
    const digest = hexToBytes(balanceStatementDigest(statement));
    expect(at.statement(digest, 0).equals(at.statement(new Uint8Array(32), 0))).toBe(false);
    // One record per attester epoch: after a rotation the current set records the same statement anew (G5).
    expect(at.statement(digest, 0).equals(at.statement(digest, 1))).toBe(false);
  });

  it("records a statement with up to six attester signatures in one transaction", async () => {
    const keys = Array.from({ length: 7 }, () => ed25519.utils.randomPrivateKey());
    const record = (n: number) => recordStatementInstructions(program, payer, statement, keys.slice(0, n).map((k) => signStatement(statement, k)), undefined, 0);
    expect(size(await record(6))).toBeLessThanOrEqual(LIMIT);
    expect(size(await record(7))).toBeGreaterThan(LIMIT);
  });

  it("claims ten copies in one transaction with a proof for a set of up to 128 pieces", async () => {
    const claim = (depth: number) =>
      claimInstructions(program, {
        payer,
        route: key(3),
        collection: key(1),
        recipient: key(5),
        statement,
        alreadyClaimed: 0n,
        count: 10,
        metadata: { name: "AZAT #2", uri: `https://arweave.net/${"x".repeat(43)}`, contentSha256: new Uint8Array(32) },
        setIndex: 0,
        proof: Array.from({ length: depth }, () => new Uint8Array(32)),
        epoch: 0,
      });
    expect(size(await claim(7))).toBeLessThanOrEqual(LIMIT);
    expect(size(await claim(9))).toBeGreaterThan(LIMIT);
  });
});
