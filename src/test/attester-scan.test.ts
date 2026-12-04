// The attester's outflow scan (src/migration/attester.ts) against providers that cap eth_getLogs: every block is
// covered exactly once, the window narrows to what the provider accepts and stays there, and any other failure stops
// the scan rather than skipping blocks.
import { describe, expect, it } from "vitest";
import { scanInWindows } from "@/migration/attester";

/** A provider that refuses ranges wider than `cap` and returns each block number in range as one "log". */
function provider(cap: bigint, refusal = "query exceeds max block range 1000") {
  const calls: [bigint, bigint][] = [];
  const query = async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
    calls.push([fromBlock, toBlock]);
    if (toBlock - fromBlock + 1n > cap) throw Object.assign(new Error("RPC error"), { details: refusal });
    return Array.from({ length: Number(toBlock - fromBlock + 1n) }, (_, i) => fromBlock + BigInt(i));
  };
  return { key: {}, calls, query };
}

describe("the outflow scan", () => {
  it("covers every block once, narrowing to the provider's cap", async () => {
    const p = provider(1_000n);
    const blocks = await scanInWindows(p.key, 5n, 12_345n, p.query);
    expect(blocks).toEqual(Array.from({ length: 12_341 }, (_, i) => 5n + BigInt(i)));
    // Remembered: a second scan starts at the window that worked.
    const before = p.calls.length;
    await scanInWindows(p.key, 0n, 2_999n, p.query);
    expect(p.calls.slice(before).every(([a, b]) => b - a + 1n <= 1_000n)).toBe(true);
  });

  it("waits when the provider asks for fewer requests, without narrowing or skipping", async () => {
    // thirdweb's answer after six queries in a row on Sepolia (2026-12-03), which used to read as a range too wide.
    const p = provider(1_000n);
    const plain = p.query;
    let sinceWait = 0;
    const waits: number[] = [];
    const limited: typeof p.query = async (range) => {
      if (sinceWait++ >= 6) throw Object.assign(new Error("Request exceeds defined limit."), { details: "Rate limit exceeded. Upgrade your plan" });
      return plain(range);
    };
    const blocks = await scanInWindows(p.key, 1n, 20_000n, limited, 1_000n, async (ms) => {
      waits.push(ms);
      sinceWait = 0;
    });
    expect(blocks).toEqual(Array.from({ length: 20_000 }, (_, i) => 1n + BigInt(i)));
    expect(waits).toEqual([1_000, 1_000, 1_000]);
    expect(p.calls.every(([a, b]) => b - a + 1n === 1_000n)).toBe(true);
  });

  it("gives up on a provider that keeps refusing", async () => {
    const waits: number[] = [];
    const never = async () => {
      throw Object.assign(new Error("HTTP request failed."), { details: "Too Many Requests" });
    };
    await expect(scanInWindows({}, 0n, 10n, never, 50n, async (ms) => void waits.push(ms))).rejects.toThrow("HTTP request failed.");
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  it("stops on any other error instead of skipping blocks", async () => {
    const pruned = provider(10n, "pruned history unavailable");
    pruned.query = async () => {
      throw Object.assign(new Error("RPC error"), { details: "pruned history unavailable" });
    };
    await expect(scanInWindows(pruned.key, 0n, 50n, pruned.query)).rejects.toThrow("RPC error");
    const tight = provider(50n);
    await expect(scanInWindows(tight.key, 0n, 10_000n, tight.query)).rejects.toThrow(); // below the smallest window it gives up
  });
});
