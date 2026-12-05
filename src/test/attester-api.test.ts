// The attester service's wire format (src/migration/attester-api.ts): what crosses between the app and an attester
// is checked strictly on both sides. The service itself runs in the Gateway test bed (npm run test:gateway).
import { ed25519 } from "@noble/curves/ed25519";
import { Keypair } from "@solana/web3.js";
import { bytesToHex, hexToBytes } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ATTESTER_API, collectStatement, parseRetirementRequest, retirementRequestToWire, statementFromWire, statementToWire, type GatewayExpectation } from "@/migration/attester-api";
import { balanceStatementDigest, retirementAddressV2, type BalanceStatement } from "@/migration/gateway-encoding";

const valid = () => ({
  purpose: "migrate",
  target: Keypair.generate().publicKey.toBase58(),
  recipient: Keypair.generate().publicKey.toBase58(),
  chainId: "1",
  contract: "0x495f947276749ce646f68ac8c248420045cb7b5e",
  tokenId: "115792089237316195423570985008687907853269984665640564039457584007913129639935",
});

describe("a retirement request", () => {
  it("round-trips, with the contract in its checksummed form and a 256-bit token ID", () => {
    const parsed = parseRetirementRequest(valid());
    expect(parsed.contract).toBe("0x495f947276749Ce646f68AC8c248420045cb7b5e");
    expect(parsed.tokenId).toBe((1n << 256n) - 1n);
    expect(parseRetirementRequest(retirementRequestToWire({ ...parsed, block: 7n }))).toEqual({ ...parsed, block: 7n });
  });

  it("never takes a holder, and refuses anything not exactly in its form", () => {
    expect(() => parseRetirementRequest({ ...valid(), holder: "0x0000000000000000000000000000000000000001" })).toThrow("Unknown field: holder.");
    expect(() => parseRetirementRequest({ ...valid(), purpose: "reward" })).toThrow("migrate");
    for (const tokenId of ["-1", "01", "1e3", " 1", "0x1", 1, (1n << 256n).toString()]) expect(() => parseRetirementRequest({ ...valid(), tokenId })).toThrow();
    expect(() => parseRetirementRequest({ ...valid(), chainId: (1n << 64n).toString() })).toThrow("too large");
    expect(() => parseRetirementRequest({ ...valid(), contract: "0x1234" })).toThrow("Ethereum address");
    expect(() => parseRetirementRequest({ ...valid(), recipient: "not-base58!" })).toThrow("Solana address");
    expect(() => parseRetirementRequest([])).toThrow("object");
  });
});

describe("a statement on the wire", () => {
  const statement: BalanceStatement = {
    chainId: 1n,
    contract: "0x495f947276749Ce646f68AC8c248420045cb7b5e",
    standard: "ERC-1155",
    tokenId: 42n,
    holder: "0x52908400098527886E0F7030069857D2E4169EE7",
    quantity: 3n,
    blockNumber: 21_000_000n,
    blockHash: `0x${"ab".repeat(32)}`,
    blockTimestamp: 1_730_000_000n,
    nextBlockTimestamp: 0n,
  };

  it("round-trips exactly", () => {
    expect(statementFromWire(JSON.parse(JSON.stringify(statementToWire(statement))))).toEqual(statement);
  });

  it("refuses a short block hash, an unknown standard, or a quantity past 64 bits", () => {
    const wire = statementToWire(statement);
    expect(() => statementFromWire({ ...wire, blockHash: "0xab" })).toThrow("32 bytes");
    expect(() => statementFromWire({ ...wire, standard: "ERC-20" })).toThrow("ERC-721 or ERC-1155");
    expect(() => statementFromWire({ ...wire, quantity: (1n << 64n).toString() })).toThrow("too large");
  });
});

describe("collecting signatures", () => {
  afterEach(() => vi.useRealTimers());

  /** Two attesters in a Gateway's set, whose signatures take `signingMs` to come. */
  function slowAttesters(signingMs: number, health: { chainId?: string; providersDistinct?: boolean } = {}) {
    const keys = [Keypair.generate(), Keypair.generate()];
    const program = Keypair.generate().publicKey;
    const genesisHash = Keypair.generate().publicKey;
    const gateway: GatewayExpectation = { programId: program, genesisHash: genesisHash.toBytes(), chainId: BigInt(health.chainId ?? 1), threshold: 2, attesters: keys.map((k) => k.publicKey.toBytes()) };
    const source = { chainId: gateway.chainId, contract: "0x495f947276749Ce646f68AC8c248420045cb7b5e", standard: "ERC-721", tokenId: 42n } as const;
    const request = { route: Keypair.generate().publicKey, recipient: Keypair.generate().publicKey, source };
    const holder = retirementAddressV2({ genesisHash: gateway.genesisHash, gatewayProgram: program.toBytes() }, { kind: "migrate", target: request.route.toBytes() }, request.recipient.toBytes(), source);
    const statement: BalanceStatement = { ...source, holder, quantity: 1n, blockNumber: 100n, blockHash: `0x${"ab".repeat(32)}`, blockTimestamp: 1_730_000_000n, nextBlockTimestamp: 0n };
    const digest = balanceStatementDigest(statement);
    const answer = (url: URL) => {
      const key = keys[Number(url.hostname.slice(1))];
      const publicKey = key.publicKey.toBase58();
      if (url.pathname === "/v1/health") return { api: ATTESTER_API, publicKey, chainId: "1", gateway: { programId: program.toBase58(), genesisHash: genesisHash.toBase58() }, finalizedBlock: "100", sources: [], incidents: 0, providersDistinct: true, ...health };
      return { statement: statementToWire(statement), digest, publicKey, signature: bytesToHex(ed25519.sign(hexToBytes(digest), key.secretKey.slice(0, 32))) };
    };
    const fetcher = ((url: URL, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        setTimeout(() => resolve(Response.json(answer(url))), url.pathname === "/v1/health" ? 0 : signingMs);
      })) as typeof fetch;
    return () => collectStatement(["http://a0", "http://a1"], gateway, request, { fetch: fetcher });
  }

  // On devnet on 2026-12-03 three attesters signed in 21 to 23 seconds, and the client had stopped listening at 20.
  it("waits for an attester whose provider asked it to slow down", async () => {
    vi.useFakeTimers();
    const collected = slowAttesters(60_000)();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await collected).toMatchObject({ ok: true, signatures: { length: 2 } });
  });

  it("counts no attester that reads Ethereum through one provider, except on a local chain (Grok's audit of 7deeb9a)", async () => {
    expect(await slowAttesters(0, { providersDistinct: false })()).toMatchObject({ ok: false, reason: expect.stringContaining("the Gateway needs 2"), outcomes: [{ ok: false, reason: expect.stringContaining("through one provider") }, { ok: false }] });
    expect(await slowAttesters(0, { providersDistinct: false, chainId: "31337" })()).toMatchObject({ ok: true, signatures: { length: 2 } });
  });

  it("does not wait for ever", async () => {
    vi.useFakeTimers();
    const collected = slowAttesters(10 * 60_000)();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(await collected).toMatchObject({ ok: false, reason: expect.stringContaining("did not answer in time") });
  });
});
