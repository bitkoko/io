// A retirement's deadline comes from the chains' clocks and must fall a margin before the earliest settlement: the Solana
// time now (the route is still open, so it closes no sooner) plus the claim window. The margin is a tenth of the window:
// a clock's step must not bring a landing to the settlement's edge (Grok's audit of b7f35cf). A route read from a slot behind
// the clock's is refused before this (retire-check.gateway.test.ts). This computer's clock plays no part.
import { describe, expect, it } from "vitest";
import { deadlineSpanProblem, retirementDeadline, settlementMargin } from "@/migration/retire-check";

const WEEK = 604_800;
const clocks = { ethereumNow: 1_000_000n, solanaNow: 1_000_000, claimWindow: WEEK, slot: 1 };

describe("a retirement's deadline", () => {
  it("is the source chain's time plus the deployment's span, when that falls a margin before any settlement", () => {
    expect(retirementDeadline(clocks, 86_400)).toEqual({ deadline: 1_086_400n });
    expect(retirementDeadline(clocks, WEEK - settlementMargin(WEEK))).toEqual({ deadline: 1_000_000n + BigInt(WEEK - 60_480) });
  });

  it("is refused when it would come closer to the earliest settlement than the margin, not only when it reaches it", () => {
    expect(retirementDeadline(clocks, WEEK)).toMatchObject({ reason: expect.stringContaining("Nothing is offered") });
    // A span one second short of the window passed before: it left a second for the two reads and any clock step.
    expect(retirementDeadline(clocks, WEEK - 1)).toMatchObject({ reason: expect.stringContaining("60480 s before the earliest settlement") });
    expect(retirementDeadline(clocks, WEEK - settlementMargin(WEEK) + 1)).toMatchObject({ reason: expect.stringContaining("Nothing is offered") });
  });

  it("is refused when the chains' clocks have drifted so far that a late arrival could follow a settlement", () => {
    // Ethereum's clock five days and more ahead of Solana's: a day's deadline would land inside the margin.
    expect(retirementDeadline({ ...clocks, ethereumNow: 1_000_000n + 518_400n - 60_479n }, 86_400)).toMatchObject({ reason: expect.stringContaining("too far apart") });
    expect(retirementDeadline({ ...clocks, ethereumNow: 1_000_000n + 518_400n - 60_480n }, 86_400)).toHaveProperty("deadline");
    // Ethereum behind Solana only shortens it: still fine.
    expect(retirementDeadline({ ...clocks, ethereumNow: 900_000n }, 86_400)).toEqual({ deadline: 986_400n });
  });
});

describe("the margin, and a deployment's span", () => {
  it("is a tenth of the claim window, and at least a second", () => {
    expect(settlementMargin(WEEK)).toBe(60_480);
    expect(settlementMargin(600)).toBe(60);
    expect(settlementMargin(10)).toBe(1);
    expect(settlementMargin(5)).toBe(1);
  });

  it("refuses a span that leaves less than the margin, as the release's day against a week never does", () => {
    expect(deadlineSpanProblem(86_400, WEEK)).toBeNull();
    expect(deadlineSpanProblem(WEEK - 60_480, WEEK)).toBeNull();
    expect(deadlineSpanProblem(WEEK - 60_479, WEEK)).toContain("at least 60480 s (a tenth of the window) before any settlement");
    expect(deadlineSpanProblem(WEEK - 1, WEEK)).not.toBeNull();
    expect(deadlineSpanProblem(300, 600)).toBeNull();
  });
});
