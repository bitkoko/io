# Bitkoko protocols

The on-chain programs and contracts behind [bitkoko.io](https://bitkoko.io): NFT migration from Ethereum to Solana,
the Bins retire-and-redeem pilot, and Bin shares.

> **Status.** An experiment, on devnet and Sepolia only. Nothing is deployed on mainnet, and the programs have **not**
> been independently audited. An AI model (Grok) has reviewed an earlier version; what its audit of this repository found
> in the Gateway, and how it was fixed, is in [`docs/GATEWAY-SPEC.md`](docs/GATEWAY-SPEC.md) §20, and what has changed
> since is in §21 and §22. Do not use them with assets of value.

## What is here

| Part | Path | What it does |
|---|---|---|
| **Gateway** (Solana) | [`protocol/gateway/program`](protocol/gateway/program) | Mints an official, locked Metaplex Core successor for an Ethereum NFT once enough independent attesters confirm the original was retired. Spec: [`docs/GATEWAY-SPEC.md`](docs/GATEWAY-SPEC.md). |
| **Attester service** (TypeScript) | [`protocol/gateway/attester`](protocol/gateway/attester), [`src/migration`](src/migration) | One attester: reads Ethereum through two providers, and signs that a retirement address holds an original only when both agree on a finalized block. The Gateway needs a threshold of them, and at least two on mainnet. Rules: [`docs/GATEWAY-SPEC.md`](docs/GATEWAY-SPEC.md) §4. |
| **Gateway client** (TypeScript) | [`src/migration`](src/migration) | Plans a migration's transactions, reads the Gateway's accounts and checks that an asset is an official successor. The web app runs these files. |
| **Gateway end-to-end tests** | [`protocol/gateway/test-bed`](protocol/gateway/test-bed) | Whole migrations, and the ways one can go wrong, on a local Ethereum chain and a local Solana validator with the real programs. |
| **Retirement router** (Ethereum) | [`protocol/gateway/eth`](protocol/gateway/eth) | Forwards an original to its retirement address, or reverts after a deadline, so a late transfer cannot land after its migration was settled. |
| **Bins** (Solana) | [`protocol/bins/programs/bitkoko_bins`](protocol/bins/programs/bitkoko_bins) | Vaults one artwork per Bin. People retire eligible unwanted assets under a disclosed offer for a reward token; whoever gathers every token still outstanding redeems the artwork. Spec: [`docs/BITKOKO-BINS-PROTOCOL.md`](docs/BITKOKO-BINS-PROTOCOL.md). |
| **Fraction keeper** (Solana) | [`protocol/bins/programs/bitkoko_fractions`](protocol/bins/programs/bitkoko_fractions) | Swaps a Bin's reward tokens for share NFTs and back through an MPL-Hybrid escrow no person controls. Spec: [`docs/FRACTION-KEEPER.md`](docs/FRACTION-KEEPER.md). |
| **Bins client** (TypeScript) | [`protocol/bins/client`](protocol/bins/client) | Builds and checks Bins transactions; refuses any deployment it does not pin. |

Reward tokens are redemption power toward one vaulted artwork, not ownership of it or of any part of it. **One holder who
keeps or loses theirs can stop a Bin's artwork from ever being redeemed,** and nothing in the program gets around them
([`docs/BINS-D2-HOLDOUT-EXIT.md`](docs/BINS-D2-HOLDOUT-EXIT.md)). Migration moves the token, not copyright or other
rights in the artwork.

## Verify the deployed programs

Each program is built with [`solana-verify`](https://github.com/Ellipsis-Labs/solana-verifiable-build) in Docker
(image `solana-verifiable-build:4.3.0`, pinned in each workspace's `Cargo.toml`), for SBPF v3, the only version devnet
takes now. Rebuild one, then compare its hash with the deployed program's:

| Program | Devnet address | Verifiable build (sha256) |
|---|---|---|
| Gateway | `DWTwJNJjRdnKXsWmjmYAS764GynVJssWq97WrCXkAiAf` | `5f3ff25b88a6dc4fa0a5a61bc36470fc2f6ce939daa2055234082a3964a5645e` |
| Bins | `FE3CNRov5qb3CjRWmAASJgRbaxdVUhd6a2XY8ZK2hoVN` | `e0b879d875afee12817c21566d3fa4cb691dcbbdae597a2ca2976562a490b70b` |
| Fraction keeper | `BmP7Lh49c3EQE41A3nDgvbrUXEV4ZT8zTCygVn6T8sSi` | `91d5bb883ef67978f1542a8399b3d5b1fdd09f034011d85bf5bc3d7b51b006b5` |

```bash
cd protocol/bins                                              # or protocol/gateway/program for the Gateway
solana-verify build --arch v3 --library-name bitkoko_bins     # bitkoko_fractions, bitkoko_gateway
solana-verify get-executable-hash target/deploy/bitkoko_bins.so
solana-verify get-program-hash -u devnet FE3CNRov5qb3CjRWmAASJgRbaxdVUhd6a2XY8ZK2hoVN
```

The two hashes must match. The retirement router is deployed on Sepolia at
`0xB161F03C3A8659E2abc7cCE5EF32FaF17058063B`.

## Build and test

- **Bins and the fraction keeper:** see [`protocol/bins/README.md`](protocol/bins/README.md). In short, with
  `cargo-build-sbf` from Agave 4.x and Rust 1.98.1: `cargo +1.98.1 test -p bitkoko_bins --tests` and
  `cargo +1.98.1 test -p bitkoko_fractions`.
- **Gateway:** see [`protocol/gateway/program/README.md`](protocol/gateway/program/README.md):
  `cargo test -p bitkoko_gateway`.
- **Attester service and Gateway client,** with Node 22.12 or later, from the repository root: `npm ci`, then `npm test`
  and `npm run typecheck`. Running an attester: [`protocol/gateway/attester/README.md`](protocol/gateway/attester/README.md).
- **Ethereum:** `cd protocol/gateway/eth && forge install OpenZeppelin/openzeppelin-contracts && forge build`
  (OpenZeppelin is used only by the test token contracts).

### The Gateway's end-to-end tests

They migrate NFTs for real, between an Ethereum chain (anvil) and a Solana validator that they start on your machine and
stop afterwards. No key, account or testnet is needed. Besides Node they need
[Foundry](https://getfoundry.sh), Rust, and the Agave 4.x command-line tools on your `PATH`; set `AGAVE_BIN` to their folder
if it is not `~/.local/share/solana/agave-v4.3.2/solana-release/bin`.

```bash
npm ci
protocol/bins/scripts/fetch-fixtures.sh   # Metaplex Core's mainnet program, checked against its pinned hash
npm run test:gateway
```

The first run takes longer: it fetches OpenZeppelin and the OpenSea Shared Storefront's verified source (also checked
against a pinned hash) and builds the Gateway.

## Not in this repository

The bitkoko.io web app with its own tests, the deployment scripts, the working plan and the review records. Some specs
name them. The files in `src/` are the app's own, unchanged: the part that the attester service and the Gateway client run.

## Security and license

Report a vulnerability privately: see [`SECURITY.md`](SECURITY.md). MIT licensed ([`LICENSE`](LICENSE)); third-party
licenses for the test fixtures are in [`protocol/bins/licenses`](protocol/bins/licenses).

[bitkoko.io](https://bitkoko.io) · [X: @bitkokoio](https://x.com/bitkokoio)
