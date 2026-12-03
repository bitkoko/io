# Bins fuzz test (Trident)

A [Trident](https://github.com/Ackee-Blockchain/trident) 0.12.0 fuzz test for the Bins program
(spec §7 items 4–7). It runs the program from `../target/fuzz/bitkoko_bins.so`: the deployed source,
built for SBPF v0 because Trident 0.12's VM cannot run the v3 build that is deployed. It runs together with the real Metaplex Core and Token Metadata binaries pinned
in `../fixtures/` (see `Trident.toml`).

```bash
cargo install trident-cli --version 0.12.0 --locked      # once
cd protocol/bins
~/.local/share/solana/agave-v4.3.2/solana-release/bin/cargo-build-sbf --arch v0 --manifest-path programs/bitkoko_bins/Cargo.toml --sbf-out-dir target/fuzz
cd trident-tests
BINS_FUZZ_ITERATIONS=20000 trident fuzz run --with-exit-code fuzz_bins   # default 500 x 100 flows
trident fuzz run --with-exit-code fuzz_bins <hex master seed>            # repeat a run
../scripts/fuzz-check-harness.sh     # shows the harness catches seven planted bugs
```

`--with-exit-code` makes a run exit non-zero on any finding. Findings are printed on stderr as
`FINDING (...)` lines. In parallel mode Trident reports panics only through its progress bar,
which prints nothing when the output is not a terminal, so the harness prints them itself.

## What one iteration does

From an empty chain: a Bin with a random cost C (1–300) and `close_after` 1–5 days away, four
users, and twenty junk sources: per user two Core assets, an NFT, a pNFT and an SPL token with
random decimals and balance.
- **Initialization.** Only the program's upgrade authority (fixed in `Trident.toml`) initializes
  the config. The same call by the admin and by a first caller must fail first, and so must the
  upgrade authority naming itself as admin (A3).
- **Activation** must refuse the deployment's own addresses as recovery recipient. The recipient
  is then the admin or a random key (A3).

Then 100 flows picked at random from:

| Flow | What varies |
|---|---|
| `permit`, `token_permit` | caller (mostly the admin), source (sometimes the Bin, the reward mint, an NFT mint or a random address), permitted owner, reward (sometimes 0 or above C), amount (sometimes 0 or above the balance), deadline (sometimes past) |
| `revoke`, `replace` | any permit of either kind, mostly the latest revision of its chain; caller; for a replacement new terms that are sometimes invalid (A2) |
| `intake` (three flows) | mostly aimed at an unused permit and its owner, otherwise any user and source; usually the latest revision, now and then an older, revoked one |
| `intake_with_swapped_account` | the same, with one account of the instruction replaced by another known or fresh address |
| `pause`, `close`, `redeem` | caller, recipient; the recovery account a close names (sometimes the caller); a redemption's `max_tokens_to_burn` (what is outstanding, one less, a random lower amount, or no limit); before a redemption, holders sometimes pass every token to the redeemer |
| `return_unclaimed` | caller, the recovery account it names (sometimes the caller); after the close, holders sometimes send every token to the reserve first (A3) |
| `holder_moves` | holders burn tokens, send them to the reserve or pass them on, sometimes more than they hold |
| `time_passes` | seconds to a day |

## What it checks

- **The verdict of every transaction.** The harness keeps its own model of the deployment and
  predicts whether the program must accept each transaction. Accepting what the model rejects,
  or rejecting what it accepts, is a finding. Every intake with a swapped account must fail.
- **Rollback.** A rejected transaction must leave every watched account unchanged: config, Bin,
  campaign, reserve, reward mint, Bin asset, permits, receipts, holders' reward accounts and the
  source.
- **§5 and §6 after every flow.** B = U + P and reserve >= U while open, U = 0 after close; P,
  burned at close, the Bin's cost, status and custody match the model; supply = C - burned at
  close - D - E = reserve + holders; the receipt count and the history chain recomputed from the
  receipts; every source destroyed exactly when the model retired it; every permit's terms,
  revision, used and revoked flags as the model recorded them.

## Limits

- Trident 0.12 is not coverage-guided: it runs these flows with seeded random inputs. Coverage
  reports need the program deployed natively through its entrypoint, and this test deliberately
  runs the `.so`.
- Trident does not verify signatures; an account marked as signer counts as signed. The harness
  only marks users, the admin and fresh addresses as signers, never a PDA.
- Locked, delegated and Token-2022 NFTs, verified collections and the Core asset signer are not in
  these flows; LiteSVM tests cover them.
