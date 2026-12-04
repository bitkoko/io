# Bitkoko Gateway — Solana program

Migrates a retired Ethereum NFT to a locked Metaplex Core successor on Solana. Spec:
[`docs/GATEWAY-SPEC.md`](../../../docs/GATEWAY-SPEC.md) (draft, for review; §12 lists what building it changed).
Plan: `docs/PROTOCOL-PLAN.md` §14 (M2).

Program ID `DWTwJNJjRdnKXsWmjmYAS764GynVJssWq97WrCXkAiAf` (since 2026-11-26); its keypair is in `target/deploy/` on
the machine that made it, not in git. The first ID, `5h3NVhAfyeNGXXCj7RcmnUrDQ3QaRqGaP1KadaVTLZ3V`, is retired: devnet
holds its accounts in the layouts before `claim_window`, `closed_at`, `resumed_at`, `pending` and `settled`, which no
instruction can resize (its keypair is kept as `bitkoko_gateway-v1-keypair.json`). Its own Cargo workspace, so the reviewed Bins build
(`protocol/bins`) is never touched.

## Build and test

Needs `cargo-build-sbf` from Agave 4.x, as Bins does (see `protocol/bins/README.md`).

```bash
SBF=~/.local/share/solana/agave-v4.3.2/solana-release/bin/cargo-build-sbf
$SBF --arch v3 --manifest-path programs/bitkoko_gateway/Cargo.toml --sbf-out-dir target/deploy
cargo test -p bitkoko_gateway                                  # encodings against the spec's test values, signature parsing
anchor idl build -p bitkoko_gateway -o idl/bitkoko_gateway.json
anchor idl type idl/bitkoko_gateway.json -o idl/bitkoko_gateway.ts
```

End to end, from the repository root: `npm run test:gateway`. It builds this program, starts anvil and a local
Solana validator with the real Core program, and runs every step: a reviewed source, a route the creator signs, a
metadata set, a retirement on Ethereum, the attesters' statement recorded, the claim, and the refusals.

## Instructions

| Instruction | Who | What |
|---|---|---|
| `init_config` | the upgrade authority, once | admin, genesis hash, attesters, threshold (≥ 2 on mainnet), claim window (≥ 7 days on mainnet) |
| `set_attesters` | admin | removes attesters or raises the threshold, at once; a statement recorded before is used only if the new set records it again |
| `propose_attesters` | admin | announces any other attester set (threshold ≥ 2 on mainnet); it can take effect after the claim window |
| `cancel_attester_change` | admin | withdraws it |
| `apply_attesters` | anyone, after the wait | the announced set takes effect, unless the attesters changed meanwhile |
| `add_source` | admin | a reviewed source contract and its kind |
| `register_route` | the creator (Ethereum signature) and their Solana wallet; the admin too unless the source is creator-encoded | opens a route into a collection created in the same transaction |
| `add_metadata_set` | the route's metadata authority | an append-only set of approved successor metadata |
| `set_route_paused` | admin | pauses or resumes a route's claims; resuming restarts a closed route's claim window |
| `close_route` | the route's collection authority (the creator's Solana wallet) | no new retirements; claims stay open for the claim window |
| `reserve_migration` | anyone, while the route is open | registers a migration before its original is retired: its ledger, and its metadata checked |
| `settle_migration` | anyone, after the claim window | closes a registered migration that has nothing left to claim, on a statement about a block after the window |
| `seal_route` | anyone, after the claim window, with every registered migration settled | the route hands its collection to the sealed key; no claims afterwards |
| `record_statement` | anyone, with a threshold of attester signatures | records a balance statement, once per attester epoch |
| `claim_migration` | anyone | mints successors to the recipient the retirement named, on a statement about a block at most six hours old |
