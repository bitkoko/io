# The fraction keeper

One Bin's redemption tokens as n share NFTs, through Metaplex's MPL-Hybrid, with an escrow no person controls.
Plan: PROTOCOL-PLAN.md §19.3. Program: `protocol/bins/programs/bitkoko_fractions`
(`BmP7Lh49c3EQE41A3nDgvbrUXEV4ZT8zTCygVn6T8sSi` on local chains). Tests: `programs/bitkoko_fractions/tests/keeper.rs`.

## What it does

- **k tokens swap for one share, and one share swaps back for k.** The swaps are MPL-Hybrid's own `capture_v1` and
  `release_v1` (`MPL4o4wMzndgh8T1NVDxELQCj5UQfYTYEkabX3wNKtb`), which holders call directly. Metaplex charges 0.005 SOL
  per swap.
- **Whoever gathers every share** releases them for every token and redeems the Bin with the Bins program, unchanged.
- **The keeper only sets this up:** it creates the collection and the escrow, and mints shares 1 to n into the escrow.

## Accounts

All seeds start with `fractions-v1`; `bin` is the Bins program's Bin account.

| Account | Address | Holds |
|---|---|---|
| `Fractions` | `["fractions", bin]` | bin, mint, collection, escrow, k, n, minted, name, uri |
| authority | `["authority", bin]` | A system account with no data. It is the collection's update authority, the escrow's authority and its fee location. |
| collection | `["collection", bin]` | A Core collection, "\<name\> shares" |
| share *i* | `["fraction", bin, i as u16 LE]` | A Core asset, "\<name\> share *i* of *n*". Its Attributes plugin (Bin, Share, Shares, Tokens) is locked, with authority None. |
| escrow | MPL-Hybrid `["escrow", collection]` | The shares not yet taken, and k tokens for each share taken out |

## Instructions

**`setup(k, n, name, collection_uri, uri)`**
- **Signer:** the Bins deployment's admin (`Config.admin`). Allowed once per Bin.
- **Requires:**
  - the Bin is this deployment's and is Active;
  - the mint is its redemption token;
  - 1 ≤ n ≤ 100, k ≥ 1, and n × k ≤ the Bin's cost;
  - a name of 1 to 32 bytes, and URIs of 1 to 200.
- **Does:**
  - creates the collection;
  - funds the authority for MPL-Hybrid's rent, keeping it rent-exempt;
  - calls `init_escrow_v1` with amount = k, no token fee, no SOL fee, and no metadata reroll.

**`mint_fractions(count)`**
- **Signer:** anyone, who pays.
- **Does:** mints the next `count` shares into the escrow, in order.
- **Refuses:** any share past n, and any address that is not the next share's.
- **Batch size:** 4 shares fit in 200,000 compute units.

Lamports sent ahead of time to a future keeper address are swept to the payer, so they block nothing.

## Why nobody controls the escrow

MPL-Hybrid gives two keys powers over the escrow ([spike](../protocol/bins/programs/bitkoko_bins/tests/mpl_hybrid_fractions.rs)):
- **The collection's update authority** can reprice with `update_escrow_v1`.
- **The escrow's recorded authority** can take everything it holds with `migrate_tokens_v1` and `migrate_nft_v1`.

Here both are the keeper's authority PDA. The keeper signs only three things: creating the collection, creating the
escrow, and creating shares 1 to n. Tested: the admin and a stranger both fail to do each of these:
- reprice the escrow;
- take its tokens;
- mint into the collection;
- rename it or take its authority;
- add a delegate;
- change a share's attributes.

**The invariant,** checked after each of 1,200 random steps (3 seeds × 400): the escrow holds k × (shares outside it),
plus any tokens sent to it directly. The steps are captures, releases, share sales, token transfers, burns and direct
sends. The Bin's outstanding supply never changes, and every share outside the escrow still releases for k.

## Limits

A Bin's permanent-lock rule ([BITKOKO-BINS-PROTOCOL.md](BITKOKO-BINS-PROTOCOL.md) §4.6) holds for shares too: one share that can
never come back keeps the artwork in the vault for good.

- **A burned share strands its k tokens,** and so do tokens sent straight to the escrow. The Bin can then not be
  redeemed: this is the holdout case, the same as tokens sent to a dead address. The app says so when shares are set up
  and when one is taken. The owner accepted this for the experiment on 2026-12-03. A cure would be the D2 exit
  ([BINS-D2-HOLDOUT-EXIT.md](BINS-D2-HOLDOUT-EXIT.md)), which is not built.
- **A holder can also lock their own share for good** (Grok review, S1): Core lets an owner add a freeze that nobody can
  lift. The share can then not be returned, sold or burned, and its k tokens stay in the escrow. It is the same holdout:
  that holder could have kept or burned the share instead. They lose the share, nobody else loses a token, and a share
  that was sold on is out of the seller's reach (`a_holder_can_lock_only_their_own_share_for_good`). Core's `AddBlocker`
  on each share would stop it, but also the freeze that marketplaces use to list without escrow, and it would not stop
  a burn. So the program stays as it is.
- **Metaplex can upgrade MPL-Hybrid** (upgrade authority `bfQVv6ni…Fubb`, read 2026-12-04), and Core, which
  every part of Bitkoko uses (the same authority). It is a program's address, most likely a multisig's
  vault; whether an upgrade waits is Metaplex's to say, so assume it does not. The app refuses a share swap when MPL-Hybrid's bytes are not the pinned ones, and the release check reads both on
  mainnet. The fallback, a wrap of our own, is in §19.3.
- **Shares of one artwork may count as securities** in some places (§19.3). Bitkoko has had no legal
  advice on it.

## Costs (LiteSVM, mainnet binaries)

| Step | Cost |
|---|---|
| `setup` | 0.0105 SOL: collection, escrow, fee account and state |
| A share | 0.0044 SOL: Core's 0.0015 SOL fee and rent with the attributes. 100 shares cost 0.44 SOL. |
| A swap | 0.005 SOL to Metaplex, and the token account's rent the first time |
