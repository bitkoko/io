// G4 of the Codex review (docs/GATEWAY-CODEX-AUDIT-2026-11-21.md): the second provider used to confirm only the
// block header, so a faulty primary could fabricate a balance or hide an outflow. Now the finality, the balance and
// the outflow search are read from both, and any disagreement or failure signs nothing.
import { describe, expect, it, vi } from "vitest";
import { ContractFunctionExecutionError, ContractFunctionRevertedError, parseAbi, type Address } from "viem";
import { readBalanceStatement, type AttesterClient } from "@/migration/attester";
import type { SourceToken } from "@/migration/gateway-encoding";

const holder = "0x1111111111111111111111111111111111111111" as const;
const erc1155 = { chainId: 1n, contract: "0x2222222222222222222222222222222222222222" as const, standard: "ERC-1155" as const, tokenId: 1n };
const erc721 = { ...erc1155, standard: "ERC-721" as const };

function provider(opts: { quantity?: bigint; finalized?: bigint; outflow?: boolean; owner?: string; read?: () => Promise<unknown> } = {}) {
  const { quantity = 1n, finalized = 100n, outflow = false } = opts;
  return {
    getBlock: vi.fn(async (arg: { blockTag?: string; blockNumber?: bigint }) => ({
      number: arg.blockNumber ?? finalized,
      timestamp: 1_000n + (arg.blockNumber ?? finalized),
      hash: `0x${(arg.blockNumber ?? finalized).toString(16).padStart(64, "0")}`,
    })),
    readContract: vi.fn(opts.read ?? (async ({ functionName }: { functionName: string }) => (functionName === "ownerOf" ? (opts.owner ?? holder) : [quantity]))),
    getLogs: vi.fn(async () => (outflow ? [{ args: { id: 1n, ids: [1n], tokenId: 1n }, blockNumber: 99n, transactionHash: "0x01" }] : [])),
  };
}
const asClient = (p: ReturnType<typeof provider>) => p as unknown as AttesterClient;
const read = (a: ReturnType<typeof provider>, b: ReturnType<typeof provider>, source: SourceToken = erc1155, block?: bigint) =>
  readBalanceStatement(asClient(a), asClient(b), { source, holder, block });

describe("an attester's two providers", () => {
  it("sign when both agree on the block, the balance and the outflow search", async () => {
    const [a, b] = [provider(), provider()];
    const result = await read(a, b);
    expect(result).toMatchObject({ ok: true, statement: { quantity: 1n, blockNumber: 100n } });
    expect(b.readContract).toHaveBeenCalled();
    expect(b.getLogs).toHaveBeenCalled();
  });

  it("refuse when the second holds a different balance (was: the primary's 1 was signed)", async () => {
    const result = await read(provider({ quantity: 1n }), provider({ quantity: 0n }));
    expect(result).toEqual({ ok: false, reason: "The providers disagree about the balance at block 100 (1 and 0)." });
  });

  it("record an incident when both see an outflow, and only refuse, for now, when one does (Grok review, E2)", async () => {
    expect(await read(provider({ outflow: true }), provider({ outflow: true }))).toMatchObject({ ok: false, incident: true });
    for (const [a, b] of [
      [provider(), provider({ outflow: true })],
      [provider({ outflow: true }), provider()],
    ]) {
      const result = await read(a, b);
      expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("disagree about whether") });
      expect(result).not.toHaveProperty("incident");
    }
  });

  it("use a block final on both (was: the primary's head, which the second had not finalized)", async () => {
    const result = await read(provider({ finalized: 100n }), provider({ finalized: 90n }));
    expect(result).toMatchObject({ ok: true, statement: { blockNumber: 90n } });
    expect(await read(provider({ finalized: 100n }), provider({ finalized: 90n }), erc1155, 100n)).toEqual({
      ok: false,
      reason: "Block 100 is not final on both providers (final on both: 90).",
    });
  });

  it("refuse when the providers disagree about an ERC-721's owner", async () => {
    const other = "0x3333333333333333333333333333333333333333";
    expect(await read(provider(), provider({ owner: other }), erc721)).toMatchObject({ ok: false, reason: expect.stringContaining("disagree about the balance") });
  });

  it("treat a reverted ownerOf as holding nothing, but a provider failure as no answer", async () => {
    const reverted = () =>
      Promise.reject(new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: parseAbi(["function ownerOf(uint256) view returns (address)"]), functionName: "ownerOf" }), { abi: [], functionName: "ownerOf" }));
    expect(await read(provider({ read: reverted }), provider({ read: reverted }), erc721)).toMatchObject({ ok: true, statement: { quantity: 0n } });
    const down = () => Promise.reject(new Error("fetch failed"));
    await expect(read(provider(), provider({ read: down }), erc721)).rejects.toThrow("fetch failed");
  });

  it("say nothing about a block before the one their search for outflows starts at (was: an empty search, and a signature)", async () => {
    const asked = { source: erc1155, holder: holder as Address, outflowFrom: 101n };
    const [a, b] = [provider({ outflow: true }), provider({ outflow: true })];
    expect(await readBalanceStatement(asClient(a), asClient(b), asked)).toEqual({ ok: false, reason: "Block 100 is before block 101, where the search for outflows starts, so nothing can be said about it." });
    // From the block itself on, the search is made, and finds the outflow.
    expect(await readBalanceStatement(asClient(a), asClient(b), { ...asked, outflowFrom: 100n })).toMatchObject({ ok: false, incident: true });
  });
});
