import { describe, expect, it } from "vitest";
import { Connection, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { solanaClock, statementTimeProblem } from "@/migration/flow";
import { MAX_STATEMENT_AGE_SECONDS } from "@/migration/gateway-program";

// The Gateway takes a statement only about a block Solana's clock has reached, and a claim only within six hours of it
// (GATEWAY-SPEC §5, §8; Grok's audit of 14fd3f1). The app checks both before the wallet is asked.
describe("a statement's time", () => {
  const now = 1_796_000_000;
  const at = (seconds: number) => BigInt(now + seconds);

  it("is accepted for a claim from a fresh final block, with ten minutes left to sign and send", () => {
    expect(statementTimeProblem(at(-900), now, true)).toBeNull();
    expect(statementTimeProblem(at(0), now, true)).toBeNull();
    expect(statementTimeProblem(at(600 - MAX_STATEMENT_AGE_SECONDS), now, true)).toBeNull();
    expect(statementTimeProblem(at(599 - MAX_STATEMENT_AGE_SECONDS), now, true)).toMatch(/almost six hours old/);
  });

  it("has no age limit for a settlement: what matters there is that it is after the claim window", () => {
    expect(statementTimeProblem(at(-10 * MAX_STATEMENT_AGE_SECONDS), now, false)).toBeNull();
  });

  it("is refused for both while Solana's clock has not reached the block", () => {
    expect(statementTimeProblem(at(40), now, true)).toMatch(/Solana's clock is 40 seconds behind/);
    expect(statementTimeProblem(at(1), now, false)).toMatch(/Solana's clock is 1 second behind/);
  });

  it("is compared with the clock a program reads", async () => {
    const data = Buffer.alloc(40);
    data.writeBigUInt64LE(5n, 0); // the slot; the time is the last field
    data.writeBigInt64LE(BigInt(now), 32);
    const connection = { getAccountInfo: async (key: unknown) => (key === SYSVAR_CLOCK_PUBKEY ? { data } : null) } as unknown as Connection;
    expect(await solanaClock(connection)).toBe(now);
    await expect(solanaClock({ getAccountInfo: async () => null } as unknown as Connection)).rejects.toThrow("did not give its clock");
  });
});
