// A retirement's deadline comes from the chains' clocks and must fall before the earliest settlement: the Solana
// time now (the route is still open, so it closes no sooner) plus the claim window. This computer's clock plays no part.
import { describe, expect, it } from "vitest";
import { retirementDeadline } from "@/migration/retire-check";

const clocks = { ethereumNow: 1_000_000n, solanaNow: 1_000_000, claimWindow: 604_800 };

describe("a retirement's deadline", () => {
  it("is the source chain's time plus the deployment's span, when that falls before any settlement", () => {
    expect(retirementDeadline(clocks, 86_400)).toEqual({ deadline: 1_086_400n });
  });

  it("is refused when it would reach the earliest settlement: a span as long as the window", () => {
    expect(retirementDeadline(clocks, 604_800)).toMatchObject({ reason: expect.stringContaining("Nothing is offered") });
  });

  it("is refused when the chains' clocks have drifted so far that a late arrival could follow a settlement", () => {
    // Ethereum's clock a week and a minute ahead of Solana's: a day's deadline would land after the earliest settlement.
    expect(retirementDeadline({ ...clocks, ethereumNow: 1_000_000n + 604_860n }, 86_400)).toMatchObject({ reason: expect.stringContaining("too far apart") });
    // Ethereum behind Solana only shortens it: still fine.
    expect(retirementDeadline({ ...clocks, ethereumNow: 900_000n }, 86_400)).toEqual({ deadline: 986_400n });
  });
});
