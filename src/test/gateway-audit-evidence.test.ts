// Audit evidence for da6649e (Codex, G4), converted to refusal assertions now that the finding is fixed: the same two
// scenarios, which the reader used to accept. Broader cases are in attester-corroboration.test.ts.
import { describe, expect, it, vi } from "vitest";
import { readBalanceStatement, type AttesterClient } from "@/migration/attester";

const holder = "0x1111111111111111111111111111111111111111" as const;
const source = { chainId: 1n, contract: "0x2222222222222222222222222222222222222222" as const, standard: "ERC-1155" as const, tokenId: 1n };
function provider(quantity: bigint, finalized = 100n, outflow = false) {
  return {
    getBlock: vi.fn(async (arg: { blockTag?: string; blockNumber?: bigint }) => ({
      number: arg.blockNumber ?? finalized, timestamp: 1_000n,
      hash: `0x${"ab".repeat(32)}`,
    })),
    readContract: vi.fn(async () => [quantity]),
    getLogs: vi.fn(async () => outflow ? [{ args: { id: 1n, ids: [1n] }, blockNumber: 99n, transactionHash: "0x01" }] : []),
  };
}
const asClient = (p: ReturnType<typeof provider>) => p as unknown as AttesterClient;

describe("Gateway independent audit: dual-provider evidence (G4, fixed)", () => {
  it("refuses the primary's balance when the secondary holds zero and reports an outflow", async () => {
    const primary = provider(1n);
    const secondary = provider(0n, 100n, true);
    const result = await readBalanceStatement(asClient(primary), asClient(secondary), { source, holder });
    expect(result.ok).toBe(false);
    expect(secondary.readContract).toHaveBeenCalled();
  });

  it("does not sign at a block the secondary has not finalized", async () => {
    const primary = provider(1n, 100n);
    const secondary = provider(1n, 90n);
    const result = await readBalanceStatement(asClient(primary), asClient(secondary), { source, holder });
    expect(result.ok && result.statement.blockNumber).toBe(90n);
    expect(secondary.getBlock).not.toHaveBeenCalledWith({ blockNumber: 100n });
  });
});
