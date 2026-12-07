// A retirement's transaction, as `retirementStillSafe` checks it just before the wallet signs: it must be exactly that
// retirement's own bytes, the token from the holder through the router to the address derived for its recipient, with its
// deadline. The checks were made for those bytes and stand for no others (Grok's audit of b7f35cf, 4b). The expected calls
// are written out here from the standards' own functions, so the client's encoding is checked against them, not itself.
import { Keypair } from "@solana/web3.js";
import { type Address, decodeAbiParameters, encodeFunctionData, parseAbi } from "viem";
import { describe, expect, it } from "vitest";
import { parseDeployment } from "@/migration/deployment";
import { retirementAddressFor } from "@/migration/flow";
import { retirementBytesProblem, type PreparedRetirement, type Retirement } from "@/migration/retire-check";
import { routerData } from "@/migration/retirement-router";

const key = () => Keypair.generate().publicKey.toBase58();
const deployment = {
  version: 1,
  label: "Test",
  ethereum: {
    chainId: "11155111",
    name: "Sepolia",
    rpcUrls: ["https://rpc.example"],
    explorer: null,
    finalityMinutes: 15,
    retirementRouter: "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0",
    retireDeadlineSeconds: 300,
  },
  solana: { cluster: "devnet", genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" },
  gateway: { programId: "DWTwJNJjRdnKXsWmjmYAS764GynVJssWq97WrCXkAiAf", attesters: [key(), key(), key()], threshold: 2 },
  attesterUrls: ["https://a.example", "https://b.example", "https://c.example"],
  routes: [{ route: key(), collection: key(), name: "Test 721", contract: "0x5fbdb2315678afecb367f032d93f642f64180aa3", standard: "ERC-721", sets: [] }],
};

describe("a retirement's transaction", () => {
  const d = parseDeployment(deployment);
  const from: Address = "0x52908400098527886E0F7030069857D2E4169EE7";
  const recipient = Keypair.generate().publicKey;
  const ERC721 = parseAbi(["function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)"]);
  const ERC1155 = parseAbi(["function safeTransferFrom(address from, address to, uint256 id, uint256 value, bytes data)"]);
  // Written out here, from the standard's own call, so the app's encoding is checked against it and not against itself.
  const by721 = (r: Retirement, deadline: bigint, to = d.ethereum.retirementRouter): PreparedRetirement => ({
    deadline,
    transaction: { chainId: 11155111n, from, to: r.route.contract, value: 0n, data: encodeFunctionData({ abi: ERC721, functionName: "safeTransferFrom", args: [from, to, r.tokenId, routerData(retirementAddressFor(d, r.route, r.recipient, r.tokenId), deadline)] }) },
  });

  it("is exactly the token, from the holder, through the retirement router to the address derived for this recipient, with the deadline", () => {
    const r: Retirement = { route: d.routes[0], from, recipient, tokenId: 3n, quantity: 1n };
    const signed = by721(r, 1_300n);
    expect(retirementBytesProblem(d, r, signed)).toBeNull();
    const retirement = retirementAddressFor(d, d.routes[0], recipient, 3n);
    expect(decodeAbiParameters([{ type: "address" }, { type: "uint64" }], routerData(retirement, 1_300n))).toEqual([retirement, 1_300n]);
    // Another recipient, another address: nobody else can claim the successor.
    expect(retirementAddressFor(d, d.routes[0], Keypair.generate().publicKey, 3n)).not.toBe(retirement);
  });

  it("is told apart from any other bytes the checks were not made for (Grok's audit of b7f35cf)", () => {
    const r: Retirement = { route: d.routes[0], from, recipient, tokenId: 3n, quantity: 1n };
    const signed = by721(r, 1_300n);
    // A later deadline in the bytes than the one checked, another recipient, another token, another destination.
    expect(retirementBytesProblem(d, r, { ...by721(r, 4_900n), deadline: 1_300n })).toContain("its call differs");
    expect(retirementBytesProblem(d, r, { ...by721({ ...r, recipient: Keypair.generate().publicKey }, 1_300n) })).toContain("its call differs");
    expect(retirementBytesProblem(d, r, by721({ ...r, tokenId: 4n }, 1_300n))).toContain("its call differs");
    expect(retirementBytesProblem(d, r, by721(r, 1_300n, from))).toContain("its call differs");
    expect(retirementBytesProblem(d, r, { ...signed, transaction: { ...signed.transaction, chainId: 1n, value: 1n } })).toContain("its chain, value differ");
    expect(retirementBytesProblem(d, r, { ...signed, transaction: { ...signed.transaction, to: d.ethereum.retirementRouter } })).toContain("its contract differs");
    expect(retirementBytesProblem(d, { ...r, from: "0x0000000000000000000000000000000000000001" }, signed)).toContain("its sender, call differ");
  });

  it("sends an ERC-1155 quantity with the standard's safe transfer, through the router", () => {
    const route = { ...d.routes[0], standard: "ERC-1155" as const };
    const r: Retirement = { route, from, recipient, tokenId: 7n, quantity: 4n };
    const data = (quantity: bigint) => encodeFunctionData({ abi: ERC1155, functionName: "safeTransferFrom", args: [from, d.ethereum.retirementRouter, 7n, quantity, routerData(retirementAddressFor(d, route, recipient, 7n), 2_300n)] });
    const signed = { deadline: 2_300n, transaction: { chainId: 11155111n, from, to: route.contract, value: 0n, data: data(4n) } };
    expect(retirementBytesProblem(d, r, signed)).toBeNull();
    expect(retirementBytesProblem(d, r, { ...signed, transaction: { ...signed.transaction, data: data(5n) } })).toContain("its call differs");
  });
});
