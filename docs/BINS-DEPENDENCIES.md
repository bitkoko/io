# Bitkoko Bins Protocol — dependencies and licenses

Checked 2026-11-09, the Rust crates again 2026-12-03 (a newer LiteSVM for the tests), against `protocol/bins/Cargo.lock` and `protocol/bins/client/package-lock.json`.
The full lists, one row per crate or package with version, license and scope, are in
[`protocol/bins/licenses/`](../protocol/bins/licenses/); `protocol/bins/scripts/license-report.sh`
regenerates them. Licenses are what each package declares. This is an engineering inventory, not
legal advice; the items under "Decisions" need a lawyer before mainnet (spec §8 already requires
legal review).

## Summary

- **530 Rust crates, 161 npm packages** (110 until `@sqds/multisig` was added in step 5m). All are under permissive licenses (MIT, Apache-2.0,
  BSD, ISC, Zlib, CC0, Unicode-3.0, CDLA-Permissive-2.0, public domain), with three exceptions:
  1. **Metaplex NFT Open Source License 1.0** on `mpl-core` 0.12.1 and `mpl-token-metadata`
     5.1.1. Both are compiled into the on-chain Bins program. See below.
  2. **LGPL-3.0-only** on `rpc-websockets` 9.3.9, pulled in by `@solana/web3.js` 1.99.0 in the
     client. Off-chain only.
  3. **Bins' own license** was undeclared until 2026-11-09, when the user chose MIT:
     `protocol/bins/LICENSE`, and `license = "MIT"` in the program's `Cargo.toml` and the
     client's `package.json`. The rest of the repository has no LICENSE file; its root
     `package.json` says MIT.
- Two crates offer a copyleft option among permissive ones (`r-efi`: MIT OR Apache-2.0 OR
  LGPL-2.1-or-later), so they can be used under MIT or Apache-2.0.
- **MPL-Hybrid: no code copied.** A search for "hybrid" in the program, client and scripts finds
  nothing. MPL-Hybrid carries the same Metaplex license (its repository's `LICENSE.txt`, checked
  2026-11-09). Keep it that way: Bins and MPL-Hybrid both swap NFTs and fungible tokens through
  an escrow, so copied MPL-Hybrid code could make Bins a "Competitive Product" (§4(c) below).
  Since 2026-11-23 one test (`tests/mpl_hybrid_fractions.rs`) runs MPL-Hybrid's mainnet binary
  (`fixtures/mpl_hybrid.so`, git-ignored, hash pinned). The test encodes its public instructions by hand from
  the source; the program links none of its code.
- The Metaplex `.so` binaries the tests run against (`fixtures/*.so`) are git-ignored, so the
  repository does not redistribute them. Since step 5o they include Token Auth Rules
  (`mpl_token_auth_rules.so`), which carries the same Metaplex license (its repository's
  `LICENSE`, checked 2026-11-10). It runs only in the tests and is not compiled into the program.

## Direct dependencies

**Program** (`programs/bitkoko_bins/Cargo.toml`):

| Crate | Version | License | Used for |
|---|---|---|---|
| `anchor-lang` | 0.32.1 | Apache-2.0 | on-chain framework |
| `anchor-spl` | 0.32.1 | Apache-2.0 | on-chain SPL Token and Associated Token calls |
| `mpl-core` | 0.12.1 | Metaplex NFT OSL 1.0 | on-chain Core burn and transfer calls |
| `mpl-token-metadata` | 5.1.1 | Metaplex NFT OSL 1.0 | on-chain Token Metadata burn call, account layouts |
| `solana-sha256-hasher` | 2.3.0 | Apache-2.0 | on-chain history hash |
| `litesvm` | 0.18.3 | Apache-2.0 | tests; its Agave 4.3 crates need Rust 1.98.1 |
| `solana-account` 4, `solana-clock` 3, `solana-transaction` 4 (renamed), `bincode` 1.3 | | Apache-2.0, `bincode` MIT | tests: converting to LiteSVM's types (`tests/common/svm.rs`) |
| `solana-hash` 2 | | Apache-2.0 | tests |
| `solana-keypair` 2.2.3, `solana-signer` 2.2.1, `solana-transaction` 2.2.3, `solana-account` 2.2.1, `solana-compute-budget-interface` 2.2.2, `solana-system-interface` 1.0.0 | | Apache-2.0 | tests |
| `serde_json` 1.0.154, `base64` 0.21.7 | | MIT OR Apache-2.0 | tests (mainnet fixtures) |

**Client** (`client/package.json`, every version pinned exactly):

| Package | Version | License | Used for |
|---|---|---|---|
| `@coral-xyz/anchor` | 0.32.1 | MIT OR Apache-2.0 | program client |
| `@metaplex-foundation/mpl-core` | 1.10.0 | Apache-2.0 | demo: test Bin and Core junk |
| `@metaplex-foundation/mpl-token-metadata` | 3.4.0 | Apache-2.0 | demo: NFT and pNFT junk; NFT fixture decoding |
| `@metaplex-foundation/umi`, `umi-bundle-defaults`, `umi-web3js-adapters` | 1.6.0 | MIT | Metaplex client plumbing |
| `@noble/hashes` | 1.8.0 | MIT | terms hash |
| `@solana/spl-token` | 0.4.15 | Apache-2.0 | reward and junk token accounts |
| `@solana/web3.js` | 1.99.0 | MIT (pulls in LGPL `rpc-websockets`) | RPC |
| `@sqds/multisig` | 2.1.4 | MIT | Squads v4: the D8 rehearsal and the upgrade-authority check |
| `@types/node` 22.20.5, `tsx` 4.23.15, `typescript` 5.9.3 | | MIT, MIT, Apache-2.0 | development |

The Metaplex JavaScript clients declare Apache-2.0, unlike the Rust crates of the same names.

**Programs called on-chain** (by cross-program call; not compiled in): Metaplex Core
`CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d` and Token Metadata
`metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s`, whose repositories carry the Metaplex NFT OSL 1.0
(`main` branch, checked 2026-11-09), and SPL Token, Associated Token and System (Apache-2.0).

**Tools used to build and test:** Agave CLI and platform tools 4.3.2, Anchor CLI 0.32.1, Rust
nightly 1.95.0 (2026-02-18), Rust 1.98.1 for the program tests, Node 23.6.0.

## The Metaplex NFT Open Source License and Bins

A plain reading of version 1.0
([copy](../protocol/bins/licenses/METAPLEX-NFT-OPEN-SOURCE-LICENSE-1.0.txt), identical in both
crates):

- **Grant (§2, §3).** Apache-style: a perpetual, royalty-free license to copy, modify, make
  derivative works and distribute, plus a patent license.
- **Bins counts as a derivative work (§1).** "Derivative Works" expressly include works that
  "merely (dynamically or statically) link" to the Work. The Bins program statically compiles
  in both crates.
- **Deploying counts as distributing (§1).** "Distribution" includes making a work available
  over "a computer network or blockchain", so a mainnet deployment distributes the program.
- **What distribution requires (§4(a)).** Recipients get a copy of the license. Any modified
  Metaplex files must carry notices; Bins modified none. The source keeps Metaplex's notices.
  Any NOTICE file must be reproduced; neither crate ships one. The license copy in
  `protocol/bins/licenses/` covers the repository. A mainnet release should also link it
  wherever the program's source or verified build is published.
- **Our own terms (§4(b)).** Bins may license its own code and the combined work on its own
  terms, as long as its use of the Metaplex code follows this license.
- **No Competitive Product (§4(c)).** You may not modify the Work to produce a "commercial
  substitute" for it with "materially similar functionality". Bins modifies no Metaplex code and
  does not replace an NFT standard; it calls Core and Token Metadata to burn and transfer. Copying
  MPL-Hybrid code is where this clause could bite.
- **Trademarks (§6).** "Metaplex" may be used only to describe the origin of the code, as the
  docs do now ("Metaplex Core", "Token Metadata").
- **Revisions (§10).** The crates name version 1.0, so later versions do not apply to them.

## Decisions before mainnet

1. **Bins' own license: decided, MIT** (2026-11-09, the user). `protocol/bins/LICENSE` and the
   README's License section name both licenses. As read above, §4(b) allows MIT for Bins' code
   alongside the Metaplex license on the linked crates.
2. **Have a lawyer confirm the Metaplex reading**, especially that a program that links the
   crates, and is deployed, meets §4(a) with the license copy, that MIT for Bins' own code fits
   §4(b), and that Bins is not a Competitive Product.
3. **The LGPL package, if the app round ships a web app.** Bundling `@solana/web3.js` 1.x in a
   distributed front end brings LGPL-3.0 obligations for `rpc-websockets`, such as letting users
   replace it. `@solana/kit` (8.6.0, MIT) lists no `rpc-websockets` among its direct
   dependencies; its full tree is not checked. Scripts run on our own machines distribute
   nothing.

## Hygiene, no license effect

- `mpl-core` 0.12.1's `anchor-0-32` feature also turns on its `anchor` feature, so the build also
  compiles `anchor-lang` 0.31.3 and `solana-program` 2.3.0 next to 0.32.1 and 3.0.0. The tests
  pass; it costs build time only.
- `scripts/license-report.sh` marks normal dependencies on every target as "program" scope. That
  is a superset of what the on-chain build links; for example, `r-efi` is only used on UEFI hosts.

## Known advisories (checked 2026-12-04)

**npm.** `npm audit` in the app gave 29 findings. `overrides` in `package.json` clear all but one root cause: `ws` 8.23.1 under viem,
`uuid` 11.1.1 and `stream-json` 3.9.0 under jayson, `toml` 5.0.1 under Anchor, and two used only to build and lint (a newer lock clears `cross-spawn`). The Bins client and
`tools/arweave-upload` have the same. jayson's server cannot load that `stream-json`; nothing here uses it, as `@solana/web3.js` takes
only jayson's browser client. What is left:

- **`bigint-buffer`** (high, no fixed version), under `@solana/spl-token`. The overflow is in its native code, when something that is not
  a buffer is passed. The browser build has no native code. In Node, its one caller here, `@solana/buffer-layout-utils`, always
  passes a buffer it made, of a fixed length. npm's "fix" is `@solana/spl-token` 0.1.8, which would break the app.
- **`elliptic`** (low, no fixed version), under ethers 5 in `tools/arweave-upload`, which only the owner runs, to store files.

**Rust.** Every crate in the two `Cargo.lock` files was looked up in the OSV database. Of those with an advisory, only these are built into a
program: `bincode` 1.3.3 (unmaintained, no flaw) and `borsh` 0.10.4, which Anchor 0.32 needs; its flaw takes a list of zero-sized
values, and no account or instruction here has one. The rest (`curve25519-dalek`, `ed25519-dalek` 1, `libsecp256k1`, `rand` 0.7,
`paste`, `derivative`, `ansi_term`) are in test tools or left out of on-chain builds.

## The fuzz test

`protocol/bins/trident-tests/` is a separate workspace with its own lock file. It is not in the
lists above. It adds `trident-fuzz` 0.12.0 and its tree (Trident is MIT, by Ackee Blockchain) to
the program's own dependencies, and is used only for testing.

## Not verified

- License files inside packages were not audited against their declared licenses.
- That the deployed Core, Token Metadata and Token Auth Rules binaries were built from the
  repositories carrying the Metaplex license. Nothing ties a deployed binary to a repository here.
- `fixtures/mainnet-nfts/` and `fixtures/mainnet-accounts/` hold public on-chain account data
  (NFTs with their collection names and metadata URIs, SPL mints, Metaplex's rule set), used only
  in tests. It carries no license.
