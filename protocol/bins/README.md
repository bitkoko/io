# Bitkoko Bins Protocol — Solana program

Spec: [`docs/BITKOKO-BINS-PROTOCOL.md`](../../docs/BITKOKO-BINS-PROTOCOL.md). Plan and rules for
agents: `docs/BINS-BUILD-PLAN.md`. What actually works and what
was run: `docs/BINS-HANDOFF.md`.

Program ID `FE3CNRov5qb3CjRWmAASJgRbaxdVUhd6a2XY8ZK2hoVN` (v0.4: amendments A1 to A4). It is live on devnet, built
reproducibly in Docker; earlier deployments stay there as records (list below). Keypairs live only on the machine that
deploys (`target/deploy/`, not in git).

## Build and test

The program needs `cargo-build-sbf` from Agave 4.x (platform tools v1.57): the dependency tree
includes crates on Rust's 2024 edition, which older platform tools cannot read. Build for SBPF v3:
devnet has refused new v0, v1 and v2 programs since slot 528,768,000 (SIMD-0500), and mainnet runs v3
already. The tests run the v3 build in LiteSVM, whose Agave crates need Rust 1.98.1
(`rustup toolchain install 1.98.1`); the programs themselves build with the platform tools' own Rust.

```bash
SBF=~/.local/share/solana/agave-v4.3.2/solana-release/bin/cargo-build-sbf  # or any Agave 4.x
$SBF --arch v3 --manifest-path programs/bitkoko_bins/Cargo.toml --sbf-out-dir target/deploy
scripts/fetch-fixtures.sh            # real Metaplex Core, Token Metadata, Token Auth Rules from mainnet, hash-checked
cargo +1.98.1 test -p bitkoko_bins --tests -- --nocapture   # happy paths, attacks, random invariants
RUSTUP_TOOLCHAIN=1.98.1 anchor idl build -p bitkoko_bins -o idl/bitkoko_bins.json
# The fraction keeper (docs/FRACTION-KEEPER.md): needs bitkoko_bins.so built first, and MPL-Hybrid's fixture.
$SBF --arch v3 --manifest-path programs/bitkoko_fractions/Cargo.toml --sbf-out-dir target/deploy
cargo +1.98.1 test -p bitkoko_fractions -- --nocapture       # setup, swaps, attacks, the escrow invariant fuzzed, costs
```

`anchor build` and `anchor test` are not used: they call the `solana` CLI on `PATH`.

**Release builds** (spec D8): deploy only the verifiable build, made in Docker with the image that
`[workspace.metadata.cli]` in `Cargo.toml` pins (Agave 4.3.0). Its bytes differ from the native
build above, and two builds from the same commit are byte-identical.

```bash
solana-verify build --arch v3 --library-name bitkoko_bins   # needs Docker; writes target/deploy/bitkoko_bins.so
solana-verify get-executable-hash target/deploy/bitkoko_bins.so
solana-verify get-program-hash -u devnet <program id>  # must match the line above once deployed
```

## The web app

The bitkoko.io web app that drives these programs is not part of this repository. Two client scripts, `ui-seed` and
`test-art`, are helpers for running it against a local validator and expect it alongside.

## Client and a full run over RPC

`client/` is a TypeScript client generated from the IDL (`src/bitkoko_bins.ts` via
`anchor idl type`) with a thin wrapper, `src/bins.ts`. It runs in Node and in a browser:
`src/browser.ts` is what a web app imports, and `src/node.ts` holds the one piece that reads the
file system (a local validator's deployment). Before a Core intake, `BinsClient.retire`
moves everything the asset's Core signer holds to the owner (`src/assetSigner.ts`, spec §4.1), and
`BinsClient.retireNft` converts an NFT's `MasterEditionV1` in the intake transaction when Token
Metadata needs that (§4.7).

**Permit lookup.** Intakes name the latest revision of their permit (`BinsClient.latestPermit`,
spec §4.3), so the terms to show the owner are that revision's. An address counts as a revision
only if the program owns it and it decodes as that source's permit at that revision. The status
is `absent`, `valid`, `revoked` or `used`, and an intake on anything but `valid` is refused before
signing.

**Redemption.** `BinsClient.redemptionQuote` gives "tokens required now" only once redemption is
open, and `redeemIx` passes it as the on-chain limit `max_tokens_to_burn` (§4.6, A3).

**Supported deployments.** A `BinsClient` is constructed with the `Deployment` it may use and
checks it in `ready()` before every builder and every read, so wallet paths are covered, not only
`send` (review 5u, F4). It checks:
- the cluster's genesis hash;
- the program ID and the IDL version;
- the upgrade authority;
- the executable hash (`solana-verify get-program-hash`'s).

It reads the program data's slot and authority again once the last check is 5 seconds old (calls
that overlap share one check), and hashes the executable again whenever either changed. So an
upgrade to other bytes fails closed, and one to the same bytes passes. Anything not in
`SUPPORTED_DEPLOYMENTS` is refused. The localnet scripts use `localDeployment`, built from this checkout's
`target/deploy/bitkoko_bins.so`, for local endpoints only.

**Initialization.** `initConfig` is signed by the program's upgrade authority, which names a
different key as the admin (§2, A3). The local scripts deploy the program upgradeable with
`target/localnet-upgrader.json` as upgrade authority and `target/localnet-admin.json` as the
admin.

**The demo.** `client/scripts/demo.ts` runs one complete
pilot: a test Bin; four junk sources, one per intake method (a Core asset, a Token Metadata NFT,
a pNFT and SPL tokens); the reward mint, activation, four intakes, close and redemption. It reads the end state back from the chain and writes every signature to `runs/`.
It refuses mainnet (by genesis hash) and `~/.config/solana/id.json`.

```bash
scripts/localnet-demo.sh                       # fresh local validator, program + real Core and Token Metadata
BINS_KEYPAIR=~/.config/solana/bins-devnet.json \
BINS_RPC_URL=https://api.devnet.solana.com npm --prefix client run demo   # after a devnet deploy, its
                                               # entry in SUPPORTED_DEPLOYMENTS and init_config through
                                               # the upgrade multisig (or BINS_UPGRADE_KEYPAIR)
```

One deployment holds one Bin, so each deployment runs the demo once; the local script resets its
ledger every time. The demo is resumable: it saves every key and address it creates to
`target/demo-state-<cluster>-<program id prefix>.json` and skips steps the chain shows are done, so a run cut short
(for example by public-RPC rate limits) is finished by running it again.

After a completed run, `npm --prefix client run post-checks` (same environment variables)
simulates transactions that must be rejected (twelve since A3) and checks each is rejected for the
expected reason. It also checks the client's permit lookup on the retired assets.
`scripts/localnet-demo.sh` runs it on the same validator.
`BINS_CORE_SO=<path>`, `BINS_TOKEN_METADATA_SO=<path>` and `BINS_TOKEN_AUTH_RULES_SO=<path>` run the
Rust test suite against other Metaplex binaries, such as the ones deployed on devnet (`solana
program dump -u devnet <id> <file>`).

**Devnet deployments.** The upgrade authority is `Arqm7azG3WdMqZRfGTwgSDznu9H29xQzHH9aU6SqAaaW`,
a devnet-only key, except for v0.2 (below). Each deployment holds one Bin for good.
- **v0.4 `FE3CNRov5qb3CjRWmAASJgRbaxdVUhd6a2XY8ZK2hoVN`** (2026-12-03): `solana-verify build --arch v3 --library-name
  bitkoko_bins`, 732,224 bytes, executable hash `e0b879d875afee12817c21566d3fa4cb691dcbbdae597a2ca2976562a490b70b`, which
  `solana-verify get-program-hash -u devnet` reports. Its admin is `AH3hmx9noeUdNDmtKeWk7cYLKC2ELhzru68iygWRN2vs` (a separate
  devnet-only key); its Bin `AyJtURDjRc4i3fx1NEdiNZud1eoMFQGaHQZzMdojT52X`, a migrated piece, is vaulted with its campaign
  closed and shares in use. Set up with `npm --prefix client run devnet-setup`; `npm --prefix client run devnet-offers --
  <wallet>` gives a wallet four offers on a Bin that is still collecting.
- v0.4 as SBPF v0, `Bzna2dFEFjDgXctN5PwjjSaNXZb9goL12A76Qg8ubNYF` and `5RELw2jm4R7UYnw4HK55ok5jZ4Wpok3hpj7f9hWw3hsc`
  (2026-11-29), and v0.3 `3xBL89ygGEZoZFRKvP98Ceffss5pwqmQESGGBoQAd3xn` (2026-11-16): each with its one Bin redeemed.
- The three programs below predate amendments A2 and A3 and D2 Part 1, which changed the permit
  and Bin layouts and several instructions. The client refuses them: they are not in
  `SUPPORTED_DEPLOYMENTS`, and `INCOMPATIBLE_DEPLOYMENTS` names them in the refusal.
- v0.2 `QZX5VuCSnd5pxxkqWdz3E9C1no1YaLkTH1qNzzEE5hb`, the step 5n source as the verifiable build
  (sha256 `ea7a3932…`, executable hash `e63ad5c3…`, which `solana-verify get-program-hash`
  reports on devnet; handoff step 5n). Its full loop ran under the earlier native build:
  `runs/devnet-2026-11-09T14-12-21-626Z.json`; 9 of 9 must-fail checks pass on both builds.
  Its upgrade authority is the vault of the rehearsal Squads multisig
  `G9sbf1C18Udw5nk7TZzfLUuGXZ9ExoEQYPfyEPiLgot4`: 2 of 3, 60-second time lock (spec D8, handoff
  step 5m), through which it was upgraded to the verifiable build.
- v0.1 `85s8wnqevXcNN3iJHxvF2Jhd8LRbyg655SgmjKcuWZwK`, all four intake methods:
  `runs/devnet-2026-11-08T23-51-34-398Z.json`. It runs an older build (sha256 `87ebb3b9…`)
  without the §4.8 NFT-mint check or the step 5k fixes; its Bin is redeemed.
- v0 `88JSHtfqPS87pCfooie1qceHnYL8Hx1A2iTGnRNA5Yya`, Core intake only:
  `runs/devnet-2026-11-08T20-04-17-237Z.json`.

Large deploys can stop on public-RPC retries. Pass `--buffer <keypair file>` so a stopped upload
resumes into the same buffer, and leave out `--use-rpc`.

## Instructions and where the spec defines them

| Instruction | Spec | Source |
|---|---|---|
| `init_config` | §4.2, §2 trust (A2: upgrade authority only; A3: admin ≠ upgrade authority, reward mint checked) | `src/instructions/init_config.rs` |
| `set_pause` | §4.2 | `src/instructions/set_pause.rs` |
| `activate_bin(cost, terms_hash, close_after, recovery)` | §3 (A3: the recovery recipient, D9) | `src/instructions/activate_bin.rs` |
| `create_permit` | §4.3 | `src/instructions/create_permit.rs` |
| `revoke_permit`, `replace_permit` | §4.3 (A2) | `src/instructions/revoke_permit.rs`, `replace_permit.rs` |
| `retire_and_reward` (Core asset) | §4.4, §6 history chain | `src/instructions/retire_and_reward.rs` |
| `retire_metadata_nft_and_reward` | §4.7 (A1) | `src/instructions/retire_metadata_nft.rs` |
| `create_token_permit` | §4.8 (A1) | `src/instructions/create_token_permit.rs` |
| `revoke_token_permit`, `replace_token_permit` | §4.8 (A2) | `src/instructions/revoke_token_permit.rs`, `replace_token_permit.rs` |
| `retire_tokens_and_reward` | §4.8 (A1) | `src/instructions/retire_tokens.rs` |
| `close_campaign` | §4.5 (D1; A3: no supply left sends the Bin to its recovery recipient) | `src/instructions/close_campaign.rs` |
| `redeem_bin(max_tokens_to_burn)` | §4.6 (D2 Part 1; A3 limit) | `src/instructions/redeem_bin.rs` |
| `return_unclaimed_bin` | §4.9 (A3, D9) | `src/instructions/return_unclaimed_bin.rs` |

The Core asset profile check (§4.1) and the burned-state check are in `src/core_asset.rs`. What
every intake shares (open checks, payout, receipt, history, accounting) is in `src/intake.rs`.

## Layout

- `programs/bitkoko_bins/` — the Anchor 0.32.1 program and its LiteSVM tests:
  `tests/happy_path.rs` (spec §7 items 1, 10), `tests/attacks.rs` (items 2–5, 7–9),
  `tests/invariants.rs` (item 6, seeded random sequences of all intake methods),
  `tests/adapters.rs` (Token Metadata and SPL intake), `tests/core_asset_signer.rs`, `tests/review_fixes.rs` (step 5k), `tests/nft_states.rs` (delegated,
  locked, listed and Token-2022 NFTs, each pNFT case also under Metaplex's rule set),
  `tests/mainnet_nfts.rs` (real mainnet NFTs and pNFTs, also staked under their rule set or with
  a `MasterEditionV1`),
  `tests/mainnet_tokens.rs` (real mainnet SPL, Token-2022 and NFT mints),
  `tests/initializer.rs` and `tests/permit_revisions.rs` (A2, §7 item 16),
  `tests/redemption_outstanding.rs` (D2 Part 1, §7 item 17), `tests/review_5u.rs` (review 5u
  regressions, A3, §7 items 18–20), shared fixture in
  `tests/common/`, which deploys the program upgradeable as a cluster does.
- `idl/bitkoko_bins.json` — the committed IDL for clients and the harness.
- `fixtures/*.sha256` — pinned hashes of the Metaplex Core, Token Metadata and Token Auth Rules
  binaries the tests run against, and of the Squads v4 program. `scripts/fetch-fixtures.sh`
  fetches them, and copies Squads' program config and treasury accounts into `fixtures/squads/` when they are missing
  (`--update` copies them again), so a test run leaves the committed ones as they are.
- `fixtures/mainnet-nfts/` — the mint, metadata, edition and collection metadata of eight real
  mainnet NFTs and pNFTs, copied read-only by `npm --prefix client run fetch-mainnet-nfts`.
- `fixtures/mainnet-accounts/` — six real mainnet mints (BONK, SAMO, USDC, COPE, MNGO and the
  Token-2022 mint PYUSD) and Metaplex's default rule set, copied read-only by
  `npm --prefix client run fetch-mainnet-accounts`.
- `scripts/localnet-demo.sh` — the full loop on a local validator.
- `scripts/localnet-client-checks.sh` — `client/scripts/client-checks.ts` on a fresh local
  validator: the client's refusals for the Core asset signer (unmovable items, an RPC that will
  not list Core assets), Token-2022 holdings in it, and NFTs with a `MasterEditionV1`, preloaded.
- `scripts/localnet-squads-init.sh` — `client/scripts/squads-init.ts` on a fresh local validator
  with the real Squads v4 program: the deploy key hands the upgrade authority to a 2-of-3
  multisig's vault, can no longer initialize, and `init_config` runs as a vault transaction
  through proposal, two approvals and the time lock, naming a separate admin (spec §2, D8).
- `scripts/localnet-race.sh` — racing transactions (duplicate intakes, the last of the budget,
  intake against close, two redemptions) on fresh local validators, `ROUNDS` times.
- `scripts/localnet-review-probe.sh` — `client/scripts/review-5u-probe.ts`.
  - It runs on a fresh local validator, after `scripts/fuzz-check-harness.sh` has built its
    mutants.
  - The client accepts only the deployment it is given, and refuses an unknown one.
  - It also refuses another cluster, program, IDL version, upgrade authority or executable hash,
    on every builder and read.
  - A funded address is not a permit.
  - The program is then upgraded twice. With the same bytes it is still accepted; with other
    bytes every builder and read refuses.
- `trident-tests/` — a Trident fuzz test of the whole program against the real Metaplex
  binaries (its own README); `scripts/fuzz-check-harness.sh` shows it catches planted bugs.
- `client/scripts/check-upgrade-authority.ts` (`npm run check-upgrade-authority`) — checks that a
  program's upgrade authority is the agreed Squads vault, with its members, threshold and time
  lock, or that it has none, and that the config's admin is not the upgrade authority (with
  `--admin-multisig`, that it is that multisig's vault) (spec D8). The program does not enforce
  the separation; this check is the deployment requirement. Read-only.
- `client/scripts/squads-rehearsal.ts` (`npm run squads-rehearsal`) — creates a Squads multisig,
  upgrades a program through a proposal, two approvals and the time lock, or makes it immutable
  the same way (`finalize`, which needs `--confirm-immutable <program id>`). Devnet or localnet
  only.
- `scripts/license-report.sh` — every Rust crate and npm package with its version and license,
  into `licenses/`; summary and decisions in [`docs/BINS-DEPENDENCIES.md`](../../docs/BINS-DEPENDENCIES.md).
- `client/` — TypeScript client and the demo script. `runs/` — run records with signatures.

## License

Bins' own code (the program, its tests, the client and the scripts in this directory) is under the
MIT License: [`LICENSE`](LICENSE). The on-chain program also compiles in `mpl-core` and
`mpl-token-metadata`, which are under the Metaplex NFT Open Source License 1.0:
[`licenses/METAPLEX-NFT-OPEN-SOURCE-LICENSE-1.0.txt`](licenses/METAPLEX-NFT-OPEN-SOURCE-LICENSE-1.0.txt).
Anyone distributing or deploying the program must pass that license on as well. Every other
dependency and its license: [`docs/BINS-DEPENDENCIES.md`](../../docs/BINS-DEPENDENCIES.md).
