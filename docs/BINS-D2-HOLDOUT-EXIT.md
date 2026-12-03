# Bins Protocol — holdout exit (D2) proposal

Status: **Part 1 built (step 5r). Part 2 is a proposal, not built. On 2026-12-03 the owner accepted
the risk without it for the experimental launch, disclosed on the site.** Written 2026-11-10 by
Claude at the user's request and revised the same day after a review. Part 2 needs the user's
product decision, its parameters and a lawyer's review (last section) before any code. Spec references are to [BITKOKO-BINS-PROTOCOL.md](BITKOKO-BINS-PROTOCOL.md).

## The problem

Redemption (§4.6) needs one wallet to hold every token outstanding. Rewards spread the tokens
across many retirers, so redemption fails whenever some tokens cannot be brought together:

- **Lost holder.** A key holding even 1 token is gone.
- **Unwilling holder.** A holder refuses to sell, or asks any price they like.
- **Tokens nobody can move.** A holder burns tokens, sends them to the reserve, or sends them to
  some other wallet or program that cannot send them on. The last case cannot be told apart from
  a lost holder.

Nothing below guarantees that the Bin leaves the vault, or at a fair price. Part 1 removes the
cases a program can see. Part 2 adds a second way out, a sale with a disclosed minimum price.

## Part 1: redemption burns what is outstanding (built, step 5r)

`redeem_bin` burns the tokens outstanding at that moment: the reward mint's supply less the
reserve's balance. Before, it burned the cost fixed at the close. The redeemer must still hold
every one of those tokens.

- **What it fixes.** Tokens a holder burned, and tokens sent to the reserve, no longer block
  redemption. Nobody can move tokens out of the reserve, so they are not counted.
- **What it does not fix.** Tokens in a lost wallet, or sent to any other address that cannot move
  them, still count as outstanding and still block redemption. Only Part 2, or a holder's own
  recovery, helps there.
- **Nothing outstanding.** If nothing is outstanding (every token was burned or sent to the
  reserve), redemption is refused (`NothingOutstanding`). Nobody can burn zero tokens and take the
  Bin. Under A3, after the campaign closes, anyone can return it to the recovery recipient
  fixed at activation (§4.9). A close finding zero supply returns it there directly (§4.5).
- **The cost field.** The cost fixed at the close is kept and never changes. It is the most a
  redemption can burn: nothing can mint, and the reserve only grows after the close.
- **Tests:** `tests/redemption_outstanding.rs`.

## Part 2: a reserve-price auction with pro-rata proceeds (proposal)

After the close and a grace period, anyone can open an auction for the Bin with a bid at or above
a reserve price fixed at activation. The highest bid at the end buys the Bin. Each token then
claims an equal share of the winning bid by burning the token.

It is an **additional exit with a disclosed minimum price**, and it promises neither:
- **An exit.** If nobody bids the reserve, the Bin stays locked, as today.
- **A fair price.** With one bidder, the Bin sells at the reserve, whatever it might be worth.

Holders who do nothing are still owed their share. Whether they can reach it depends on their
keys (example 1).

### Parameters, fixed at activation and covered by the terms hash

| Parameter | Meaning | Suggested |
|---|---|---|
| `reserve` | Lowest opening bid, in lamports | Set per Bin, disclosed before any intake |
| `grace` | Time after the close when only direct redemption is possible | 30 days |
| `duration` | Auction length | 7 days |
| `extension` | A bid in the last `extension` moves the end to `extension` after that bid | 15 minutes |
| `max_extension` | The end never moves more than this past the original end | 24 hours |
| `min_raise` | Each bid beats the previous one by at least this | 5% |

### When the auction can start

`start_auction` needs a closed campaign and `grace` elapsed since the close, so the campaign
records the time it closed (`closed_at`).

**No admin action is needed.** Anyone can close the campaign once `close_after` has passed, and
activation puts `close_after` at most a year out (§3). If someone closes promptly at `close_after`, an auction can become eligible at
`close_after + grace`. A later close delays eligibility: transactions require a caller.

**If the rewards run out early** (U = 0 before `close_after`), direct redemption opens at once
(§4.6). The auction still waits for a close: by the admin at any time, or by anyone after
`close_after`.

Example: activation on day 0 with `close_after` on day 365, and the rewards run out on day 40.
Direct redemption is possible from day 40. If the admin never closes, anyone can close on day
365, and an auction can start on day 395.

An alternative is to start the grace clock when U reaches 0, which needs intake to record that
time. It is open decision 5.

### States

```
                 close_campaign (S' = 0)
Bin: Active ─────────────────────────────────────────────────────────▶ Returned
       │ close_campaign (S' > 0)   [or U = 0: redemption only, no auction yet]
       ▼
   Redeemable ──redeem_bin (holder of every outstanding token)───────▶ Redeemed
       │ start_auction(bid >= reserve), only after closed_at + grace
       ▼
    Auction ──place_bid(bid >= high bid * (1 + min_raise)), refunds the previous bidder
       │ settle_auction(), anyone, after the end
       ▼
     Sold ──claim_proceeds(n): burn n tokens, receive floor(n * proceeds / S*)
```

- **Redeemable** is today's state after the close. Direct redemption stays possible in it at
  any time, during the grace period and after.
- **Auction** starts only with a bid at or above the reserve. While it runs, `redeem_bin` is
  refused.
  - A holder of every token can still win and claim back all of the proceeds.
  - That is not free. They must fund the whole bid up front and get it back only after settlement
    and their own claim, less network fees and the rent for the auction accounts.
- **place_bid** moves the new bid into the auction account and refunds the previous high bid in
  the same instruction.
  - Bids are binding: there is no withdrawal, only the refund when outbid.
  - Bids are SOL, held by a program account that no admin can withdraw from.
- **settle_auction** is permissionless.
  - It records S*, the tokens outstanding then (supply less the reserve, as in Part 1).
  - It transfers the Bin to the winner and marks it `Sold`.
  - The winner's delivery address is checked when they bid, with §4.6's recipient rules, so
    settlement cannot be blocked.
- **claim_proceeds(n)** burns n tokens from the caller and pays `floor(n * proceeds / S*)`
  lamports. The tokens stay transferable, so a claim belongs to whoever holds them at the time.
  It has no deadline.

### Settlement edge cases

- **Nothing outstanding at settlement** (S* = 0: every holder burned or returned their tokens
  during the auction). Nobody can be paid. Proposed: the winning bid is refunded and the Bin goes
  to the recovery recipient fixed at activation, consistent with A3. The auction refund and
  settlement path remains proposed, not implemented.
- **Holder burns or reserve transfers during the auction** lower S*, so every other token's share
  rises. Nobody gains by burning.
- **Rounding** leaves at most one lamport per claim in the proceeds account.
- **Sniping.** A bid in the last 15 minutes extends the end, at most 24 hours past the original
  end, so an auction cannot run forever.
- **The refund** goes to the previous bidder's own signing address in the same instruction. A
  lamport credit to it cannot be refused.
- **Who pays rent.** The opening bidder pays rent for the auction and proceeds accounts. It is
  never refunded, because the proceeds account must outlive every claim.
- **After Sold**, D8 stage 3 still applies: the upgrade authority can be removed. Claims keep
  working, because the claim instruction never changes.

Invariants added to §5:
- Proceeds paid never exceed the winning bid: claims burn at most S* tokens, nothing can mint,
  and each payout rounds down.
- The Bin leaves exactly once: by redemption, sale or return.
- No admin can touch bids or proceeds.
- An outbid bidder is always refunded in full in the same instruction.

## Worked examples

All use the §5 example after the close: 75 outstanding, held as Alice 40, Bob 25, Carol 7,
Dave 3. The reserve is 30 SOL.

**1. Lost holder.** Dave loses his key. Without Part 2 nobody can ever hold all 75, so the Bin is
stuck for good. With Part 2:
- The grace period passes and nobody redeems. Erin opens an auction at 30 SOL, and nobody
  outbids her in 7 days.
- Anyone settles: Erin gets the Bin. S* = 75 and the proceeds are 30 SOL, so each token claims
  0.4 SOL. Alice claims 16 SOL, Bob 10, Carol 2.8.
- Dave's 1.2 SOL is set aside for his 3 tokens, but nobody can claim it unless someone can sign
  for those tokens. The auction freed the artwork. It did not recover Dave's money: without his
  key, his share is as lost as his tokens.

**2. Unwilling holder.** Alice buys Bob's and Dave's tokens (Dave still has his key here) and
holds 68. Carol will not sell her 7 at any price.
- Without Part 2, Alice can never redeem.
- With Part 2, after the grace period Alice opens an auction at 30 SOL. Carol bids 40, Alice bids
  42, and nobody bids again. Alice wins at 42 SOL, which is 0.56 SOL a token.
- Alice claims back 38.08 SOL for her 68 tokens. The Bin cost her 3.92 SOL net, plus fees and
  rent, and she needed 42 SOL up front until settlement.
- Carol receives 7 × 0.56 = 3.92 SOL. A holdout is paid the auction price for their share. They
  can keep the Bin from a buyer only by paying more than the buyer.

**3. Failed auction.** The reserve is 30 SOL and nobody will pay it. No auction starts, because
an auction starts only with a bid at the reserve.
- Nothing changes: the Bin stays Redeemable, direct redemption still works, nothing is escrowed.
- If the reserve is never met, the Bin stays locked for good, as it would today.
- Whether the reserve should fall over time is open decision 4.

**4. One bidder.** The art is worth far more than 30 SOL, but only Erin notices. She opens at
30 SOL and nobody else bids. She buys the Bin for 30 SOL. The reserve is a disclosed minimum,
not a valuation. The auction gives each holder 7 days to bid more, if they have the SOL.

**5. Sale with competition.**
- Erin opens at 30 SOL. Frank bids 31.5 (5% more), which refunds Erin's 30 in the same
  instruction. Erin bids 40.
- Five minutes before the end Frank bids 45, which moves the end to 15 minutes after his bid.
  Nobody bids again.
- Anyone settles: Frank gets the Bin. The proceeds are 45 SOL and S* = 75, so 0.6 SOL a token.
- If Bob had burned 5 tokens before the settlement, S* would be 70 and each token would claim
  about 0.643 SOL. Tokens burned earlier simply give their share to everyone else.

**6. Unclaimed proceeds.** Two years after example 5's sale, Dave's 3 tokens are still unclaimed:
1.8 SOL.
- The SOL stays in the proceeds account, claimable by whoever holds those tokens: Dave if he
  still has his key, or anyone he sold them to.
- A token burned after the settlement without claiming leaves its share there for good. So does
  rounding.
- The program has no sweep and no admin withdrawal. Whether unclaimed proceeds may or must go
  somewhere after some years is a legal question, not a program default.

**7. Nothing outstanding.** After the close, Alice, Bob, Carol and Dave burn all 75 tokens.
Nobody holds a claim, so Part 1 refuses every redemption. Since A3 (D9, 2026-11-12), anyone may
then send the Bin to the recovery recipient fixed at activation (spec §4.9). It no longer goes to
the admin.

## Alternatives considered

- **Optimistic buyout** (Tessera, Ethereum, 2022): a proposer offers a price, and holders reject
  it only by buying the proposer's tokens at that price within 4 days.
  - It settles faster.
  - But silence counts as acceptance at the proposer's own price, so inattentive holders can be
    bought out cheaply, and the token pool adds accounting.
  - Tessera shut down in 2023. Its contracts are Solidity, so nothing can be reused here. See the
    [mechanism write-up](https://medium.com/@wlhunter00/5fe5c2c501bb) and
    [The Block](https://www.theblock.co/news/web3/2023-05-12-fractional-nft-project-tessera-230623).
- **Holder-voted reserve** (Fractional v1, Bridgesplit on Solana): token holders vote on the
  reserve price. Votes have to follow tokens across transfers, and turnout decides the price. A
  reserve fixed in the terms is simpler and is disclosed before anyone retires anything.
- **Supermajority drag-along**: a holder of, say, 90% redeems and escrows a fixed price for the
  rest. It is simple, but the price is set in advance, not discovered.
- **Permanent collective artwork**: the Bin never leaves, and tokens are collectibles with no
  redemption promise. It is the simplest option but changes the product.
- **Keep D2 as it is**, with Part 1. **Chosen on 2026-12-03 for the experimental launch** (§9.1).

No live, audited Solana program for vault buyouts turned up in a market check on 2026-11-10, so
Part 2 would be built here. It would reuse SPL Token, Core and the System program, with no new
dependency.

## Cost to build Part 2

- Four instructions: `start_auction`, `place_bid`, `settle_auction`, `claim_proceeds`.
- An auction account and a proceeds account, two new Bin states, `closed_at` on the campaign,
  and the parameters added to `activate_bin`.
- Tests for sniping and the extension cap, refunds, settlement races, nothing outstanding at
  settlement, claims after burns, and rounding.
- New fuzz flows, client support and a fresh independent review.
- About the size of amendment A1: three to four steps, plus the review.

## Open decisions for the user and the lawyer

1. **The product question first: should the reward token carry a claim on auction proceeds?**
   Today it is "redemption purchasing power, not ownership" (§1). Part 2 makes it a claim on
   sale proceeds. That changes the promise materially, and it must be settled before Part 2 is
   built or launch copy is written. The alternatives are the collective artwork, or D2 as it is
   for devnet only.
2. **Securities law.** A claim on sale proceeds may make the token look like fractional
   ownership of an artwork. This is the main question for the lawyer, and it decides whether
   Part 2 can ship.
3. **Nothing outstanding.** Decided by A3 (D9, 2026-11-12) for after the close: the Bin goes to
   the recovery recipient fixed at activation (spec §4.5, §4.9). An auction's settlement with
   nothing outstanding should follow the same rule.
4. **The reserve.** Who sets it, how it is disclosed, and whether it falls over time if never met
   (for example, halving each year). Bitkoko setting the reserve is a conflict of interest to
   disclose.
5. **Timing.** Start the grace clock at the close, as proposed (at worst `close_after + grace`),
   or when the rewards run out.
6. **Unclaimed proceeds.** Kept forever, as proposed, or handled under unclaimed-property rules.
7. **Currency.** SOL as proposed, or USDC to keep prices stable over the auction.
8. **What the buyer gets.** The token only, or rights in the artwork: the same question as for
   redemption.
