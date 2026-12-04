# Bitkoko Bins Protocol — Solana pilot specification

Status: **frozen for v0**, 2026-11-08, with amendment **A1** (v0.1) the same day, **A2** on
2026-11-10, **A3** on 2026-11-12 and **A4** on 2026-11-27. Not audited.
Implementation in progress on branch `bins/protocol`; what actually works is recorded in
BINS-HANDOFF.md.

**Amendment A1** adds two intake methods: Token Metadata NFTs and pNFTs (§4.7) and legacy SPL
tokens (§4.8). Receipts record the method and the amount destroyed. It supersedes D3 (Core-only
intake) and changes §1, §2, §4.1–§4.4, §5, §6, §7 and §9. The Bin itself is still a Core asset.

**Amendment A2** (2026-11-10) closes two items of §9.3. Only the program's upgrade authority can
initialize a deployment, and it names the admin (§2, §4.2). An unused permit can be revoked, or
replaced by a new revision with new terms, and an intake prepared against the old one fails
(§4.3, §4.8; amends D4). It changes §2, §4.2–§4.4, §4.8, §5, §7 and §9. Permit addresses and
layouts change, so A2 is a new deployment.

**Amendment A3** (2026-11-12) fixes the findings of review 5u (BINS-REVIEW-5U.md).
- **Recovery recipient.** Activation fixes and discloses one (D9). If every outstanding token
  has been burned or returned to the reserve, the Bin goes there: at the close as before
  (§4.5), and after the close through a new permissionless `return_unclaimed_bin` (§4.9).
- **Burn limit.** `redeem_bin` takes the most the redeemer agreed to burn (§4.6).
- **Setup checks.** `init_config` refuses the upgrade authority as admin, and a reward mint with
  decimals or a freeze authority (§4.2).

It changes §2, §3, §4.2, §4.5, §4.6, §5, §7 and §9 and adds §4.9. The Bin's layout and three
instructions change, so A3 is a new deployment.

**Amendment A4** (2026-11-27) builds the migrated-artwork profile
([BINS-MIGRATED-ARTWORK-PROFILE.md](BINS-MIGRATED-ARTWORK-PROFILE.md) §3, option A). The Bin may also be a
member of a **sealed** Core collection: one handed to `6aGDizjvzL3tU286NaHCpBxfoDUzTgmB4mt8mRycRFdr`, which
nobody can sign as. That covers migrated AZAT and pieces minted and sealed on the Mint page.
- **What it requires** (`read_vault_asset`): the piece's name and link locked (ImmutableMetadata); only the
  profile's plugins on the piece and the collection, each held by nobody or by the sealed update authority;
  royalties with no rule set; no external plugin of any kind (stricter than the draft, which allows AppData on the
  piece); a plugin type the program does not know is refused.
- **What changes:** activation, close, redemption and return take an optional last account, `bin_collection`. It
  must be passed exactly when the Bin is in a collection, and be that collection, before anything burns or moves
  (`CollectionAccountMismatch`). Activation keeps a member's collection instead of removing its update authority
  (D7 still applies to a bare Bin). The check runs again after each move.
- **Unchanged:** the bare profile, the Bin's layout and every other instruction. Four errors are added at the end.
  The instruction accounts change, so clients need the new IDL; the deployed v0.3 program on devnet is unchanged.

This document defines one complete devnet experiment: retire an eligible unwanted NFT or tokens,
receive redemption tokens, and exchange enough tokens for a vaulted artwork, a **Bin**.
The **Bitkoko Bins Protocol** is the program that runs Bins. It does not assert that the
Ethereum AZAT inventory has been verified or migrated. A devnet Bin is a test asset.

## 1. Scope and decisions

- One Solana deployment, one Bin, one campaign. Decisions D1–D8 are recorded in §9.1.
- Bin asset: a Metaplex Core asset with no plugins, no external plugins and no collection,
  whose update authority is the admin's or none. Activation removes it for good (D7).
- Intake, three methods (A1), each needing an admin-issued permit; there is no open intake:
  Core assets with the same profile (§4.1, §4.4); Token Metadata NFTs and pNFTs, master editions
  only (§4.7); legacy SPL tokens, an exact amount per permit (§4.8).
- Reward: legacy SPL token, zero decimals, fixed supply C (example: 1,000 units), no mint
  authority and no freeze authority. The whole supply starts in the campaign reserve.
- The reward token is **redemption purchasing power**, not ownership of an artwork.
- No reservations (D4). Intake is one atomic transaction: the permit fixes the reward, and if
  the budget can no longer cover it the transaction fails and nothing is burned.
- No protocol fee. Users pay transaction and account rent. Burn rent refunds are shown
  separately from rewards and are measured, not promised.
- Not in v0: artwork re-entry, extra minting, a second Bin, fee burns, cross-chain intake,
  compressed receipt NFTs, fractional ownership, a receipt page or an indexer. Not accepted for
  intake: print editions, compressed NFTs and Token-2022 tokens.

A future multi-Bin token economy needs its own specification. It must not inherit a dynamic
`supply / Bins left` redemption price by accident.

## 2. Accounts and authority

Every PDA seed list starts with `b"bins-v1"`. Every instruction checks account owners,
canonical seeds, stored relationships, signers and the fixed external program IDs (Metaplex
Core `CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d`, Metaplex Token Metadata
`metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s`, SPL Token (legacy, not Token-2022), Associated
Token, System, and the instructions sysvar that Token Metadata's burn reads).

| Account | Seeds and fields | Authority |
|---|---|---|
| Config | `["bins-v1","config"]`; admin, reward mint, bin (unset until activation), intake paused | Created once, by the program's upgrade authority, which names the admin (A2). Admin pauses intake, issues, revokes and replaces permits, closes the campaign. Cannot withdraw art or reserve tokens owed to holders. |
| Bin | `["bins-v1","bin", asset]`; asset, campaign, recovery recipient (A3), cost, terms hash, status, receipt count, history head | The Bin PDA itself owns the Core asset: it is the vault. It signs a transfer only in `redeem_bin`, and to the recovery recipient when no token is outstanding: in `close_campaign` and `return_unclaimed_bin` (A3). |
| Campaign | `["bins-v1","campaign", bin]`; reward mint, budget B, unallocated U, paid P, burned at close, close-after time, status | Program accounting. One campaign per Bin in v0. |
| Reward reserve | Associated token account of (campaign PDA, reward mint) | Pays only through a valid permit; burns only in `close_campaign`. |
| Permit | `["bins-v1","permit", campaign, source, revision]`, revision as 4 little-endian bytes (A2); source (a Core asset, or a Token Metadata NFT's mint), allowed owner, reward q, deadline, terms hash, used, revision, revoked | Admin creates revision 0 (§4.3), and may revoke an unused permit or replace it with the next revision. Its terms never change: only one of used or revoked is ever set. Never closed. |
| Token permit (A1) | `["bins-v1","token-permit", campaign, mint, owner, revision]`; campaign, mint, owner, amount (raw units), reward q, deadline, terms hash, used, revision, revoked | As a permit (§4.8). A replacement keeps the mint and owner. |
| Retirement receipt | `["bins-v1","receipt", source]` for a Core asset or a Token Metadata NFT, `["bins-v1","token-receipt", token permit]` for SPL tokens. Fields in this order (§6 hashes them): bin, campaign, permit, source (asset or mint), owner, recipient, q, method, amount, slot, timestamp, terms hash, sequence, prior head, bump | Created once, in a successful intake. Never edited or closed. |
| Redemption receipt | `["bins-v1","redemption", bin]`; redeemer, recipient, amount, slot, timestamp | Created once, in redemption. |

Receipt `method` is 1 for a Core burn, 2 for a Token Metadata burn and 3 for an SPL burn;
`amount` is the units destroyed (1 for an asset or NFT, the permit's raw amount for tokens).

The owner of the retired asset or tokens signs, pays and receives the reward. No relayers or
delegated burns in v0.

**Trust.** `init_config` can be called once, and only by the program's upgrade authority, as
recorded in the program's data account; it names the admin (A2). On mainnet the upgrade authority
is the upgrade multisig's vault, signing through a Squads vault transaction, and the admin it
names is the second multisig (D8). A deployment is initialized before its program is made
immutable; after that nobody can. Configuration authority and the program's upgrade authority
are separate; an upgradeable program cannot promise immutable custody. The devnet upgrade authority is disclosed in the handoff. Mainnet follows D8:
- Upgrades need a Squads multisig with a time lock.
- The admin is a second multisig with no time lock.
- The program becomes immutable once its Bin is redeemed or returned.
- The deployed program is a verifiable build.

## 3. Setup and activation

Off-chain setup (scripts): mint the test Bin as a Core asset with no plugins and no
collection; create the reward mint with zero decimals and no freeze authority; create the
reserve token account for the campaign PDA; mint exactly C into it; remove the mint authority.

`activate_bin(cost C, terms_hash, close_after, recovery)`, signed by the admin, then in one
transaction:

1. Requires that no Bin is active in this deployment, that C > 0, and that `close_after` lies
   ahead, at most a year away (`MAX_CLOSE_AFTER`). A past value would let anyone close at once;
   a far one, such as milliseconds passed as seconds, would leave only the admin able to close.
   Requires that `recovery` is not an address of this deployment or a program the protocol calls
   (the list of §4.6), nor the zero address (A3). The recovery recipient is fixed here for good,
   recorded in the Bin and published in `BinActivated` (D9). The client names the admin, the
   depositor, unless another recipient is given.
2. Checks the asset profile (§4.1), that the admin owns the asset, and that its update
   authority is the admin's or none.
3. Transfers the asset from the admin to the Bin PDA through Metaplex Core and, if the admin
   holds the update authority, sets it to none (Core `UpdateV1`, admin signing). Then re-reads
   the asset and checks that the Bin PDA is the owner and that there is no update authority.
   Nobody can then rename the artwork, change its URI or add a plugin (D7).
4. Checks the reward mint: it is the config's mint, decimals 0, no mint authority, no freeze
   authority, supply exactly C. Checks that the reserve holds exactly C.
5. Creates the Bin (`active`) and the campaign (`active`, B = U = C, P = 0).

Any failure leaves nothing activated. No real AZAT migration is authorized by this
specification.

States: Bin `active -> redeemed | returned`. Campaign `active -> closed`.

## 4. Instructions

### 4.1 Core asset profile

This profile applies to the Bin and to Core intake. Token Metadata NFTs and SPL tokens have
their own (§4.7, §4.8).

An asset is supported if its account is owned by Metaplex Core, it deserializes as a Core
`AssetV1` with **no bytes after the base asset** (so no plugins or external plugins), and its
update authority is not a collection.

Every Core asset also has an asset signer, Core's PDA `["mpl-core-execute", asset]`, which can
hold SOL, tokens and other assets. Only the asset's owner can move them, through Core's
`ExecuteV1`. Bins neither checks nor moves them. Once the asset is burned, Core can no longer
execute for it, because it cannot read the burned asset, so whatever the signer still holds is
stranded for good. The owner can move it out with `ExecuteV1` in the intake transaction, before
the intake instruction; if the intake fails, those moves roll back too.

So the intake client must, before every Core intake (decided 2026-11-09, D6):
- List what the signer holds: its SOL, its token accounts under both token programs, and the Core
  assets it owns. It refuses if it cannot get that list.
- Plan a move to the owner for each item and simulate each move on its own. An empty token
  account is closed, frozen or not.
- Name every item that cannot be moved, and continue only if the owner agrees to leave those
  behind. Examples: a frozen balance (a pNFT, or tokens a stranger froze there), a
  non-transferable token, a permanently frozen asset. Anyone can put such an item into any
  asset's signer, so refusing outright would let a stranger block someone else's intake.
- Send the moves in the intake transaction. If they do not fit, send them first in transactions
  of their own, then the intake with anything that arrived meanwhile.

The program does not check the signer. Not covered by the client: SOL that arrives after the plan
is made, authorities the signer holds, and compressed NFTs it owns.

### 4.2 `init_config(admin)` and `set_pause(paused)`

`init_config` is signed by the program's upgrade authority (the program and its program data
account are passed and checked), which pays for the config. It records the given admin, which must
not be the zero address or the upgrade authority itself (A3, `AdminIsUpgradeAuthority`), and the
reward mint. The upgrade authority gets no admin power from it.

Different addresses alone do not make independent signers. The deployment check
(`check-upgrade-authority.ts`) also compares the two multisigs' members. It fails when members
sitting on both could meet either threshold on their own.

`init_config` also checks what activation will require of the reward mint and can already be
known (A3): 0 decimals and no freeze authority. Otherwise it fails with `BadRewardMint`, before a
deployment is spent on a mint it could never activate. The supply and the removed mint authority
are checked at activation, after the supply is minted.
`set_pause` is admin-only and
stops permit issue (`create_permit`, `create_token_permit` and the two replacements) and every intake
(`retire_and_reward`, `retire_metadata_nft_and_reward`, `retire_tokens_and_reward`). It never
stops the close or redemption.

### 4.3 `create_permit(owner, reward, deadline, terms_hash)`, `revoke_permit()` and `replace_permit(owner, reward, deadline, terms_hash)`

`create_permit`: admin-only. Requires an active campaign, intake not paused, reward > 0, deadline
in the future, and a source different from the Bin's asset. The source is a Core asset (§4.4) or
a Token Metadata NFT's mint (§4.7); only its address is recorded, and intake checks its profile.
Creates revision 0 of the source's permit. Permits do not reserve budget: they are paid first
come, first served.

Corrections (A2). A permit's terms never change, and a used permit and its receipt are kept as
they are forever. An unused permit can instead be:
- **revoked** (`revoke_permit`, admin-only): it can never pay. It works while intake is paused and
  after the close, since it only ever stops a payout.
- **replaced** (`replace_permit`, admin-only, on the latest revision, revoked or not): in one
  transaction the old revision is revoked and the next one, at the next revision's address, is
  created with new terms, any owner included. It requires what `create_permit` requires.

An intake names the exact permit it relies on. An intake built or signed against a revision that
has since been revoked or replaced therefore fails, and nothing is burned; it never takes the new
terms. The owner's client reads the latest revision, shows its terms and asks for approval again
(§6). Only the latest revision of a source can be live, because the next revision's address can
be created only once, from its predecessor.

### 4.4 `retire_and_reward()` (Core asset)

Signed by the permit's owner. One instruction, checked CPIs, in this order. Steps 1, 4 and 5
are the same for every intake method (§4.7, §4.8):

1. Requires intake not paused, an active Bin and campaign, a matching permit that is neither used
   nor revoked, the current time before the permit deadline, and q <= U.
2. Re-checks the source asset's profile, that the signer owns it, and that it is not the Bin.
3. Burns the asset through Metaplex Core with the owner signing. Checks the burned state
   afterwards (the account is emptied to Core's uninitialized marker, not deleted).
4. Transfers exactly q reward units from the reserve to the owner's associated token account.
5. Creates the receipt with method 1 and amount 1 (its address is unique per source asset, so a
   second intake of the same asset fails), appends it to the Bin's history, marks the permit
   used, sets U -= q and P += q, and emits an event.

Any failure rolls back the burn, the payout and the accounting. Network fees can still be
charged. No burn followed by an off-chain promise to pay is permitted.

### 4.5 `close_campaign()`

The admin may close at any time; anyone may close once `close_after` has passed. Requires an
active campaign.

It burns the reserve's **whole balance** (the unpaid U plus any tokens sent to the reserve
directly), records that as burned at close, and sets U = 0. Then it reads the supply left, S':
exactly the tokens holders hold.

- **If S' > 0 (D1):** sets the Bin's cost once to **C' = S'**. The cost never changes again.
  Without holder burns or direct transfers to the reserve, S' = P.
- **If S' = 0:** nobody holds a token, so nobody holds a claim. Sends the Bin asset to the
  recovery recipient fixed at activation (A3; before A3, the admin). The account passed must be
  that recipient. The Bin becomes `returned`, and `BinReturned` is emitted.

The campaign becomes `closed`. This is a one-time adjustment, not a running formula. Pricing at
S' rather than P keeps the Bin redeemable when holders burned tokens or sent them to the
reserve before the close.

### 4.6 `redeem_bin(max_tokens_to_burn)`

Signed by the redeemer, with a recipient address. It burns every token **outstanding**: the
reward mint's supply less the reserve's balance (D2 Part 1, 2026-11-10). Nobody can move tokens
out of the reserve, so they are not counted. Before Part 1 it burned the cost fixed at the close,
which tokens burned or sent to the reserve after the close made unreachable. Outstanding never
exceeds that cost, because nothing can mint and the reserve only grows after the close, and the
cost itself never changes.

Requires:
- an active Bin;
- a campaign that is closed or has U = 0;
- at least one token outstanding, and no more than `max_tokens_to_burn` (A3,
  `BurnAboveMaximum`);
- a reward token account owned by the redeemer that holds every outstanding token.

The limit is the "tokens required now" the redeemer approved. Once redemption is open the amount
outstanding can only fall: nothing can mint, the reserve shrinks only through payouts (which need
U > 0), the close burns the reserve without changing supply less reserve, and holder burns and
transfers to the reserve only lower it. Before redemption opens, each intake raises it. So a
client quotes it only once redemption is open, and a prepared redemption never burns more than
its signer approved.

With nothing outstanding nobody holds a claim and redemption is refused (`NothingOutstanding`):
nobody can burn zero tokens and take the Bin. After the close, anyone can then send it to its
recovery recipient (§4.9). The recipient may not be an address of this deployment (the config,
Bin, campaign, reserve or redemption receipt, the Bin asset or its asset signer) or a program the
instruction calls; nothing could move the Bin out of those. Burns exactly the tokens outstanding
from the redeemer's account, records that amount in the redemption receipt, transfers the Bin
asset from the Bin PDA to the recipient, checks the new owner, writes the redemption receipt,
marks the Bin `redeemed` and closes the campaign if it was still active. Any failure rolls back
both the burn and the delivery. Works while intake is paused. No admin can substitute another
artwork or change the cost.

The program refuses those addresses and no others, so any other program, mint or token account would
take the Bin and keep it. The client refuses every recipient that is not a wallet, here and for the
recovery recipient at activation: an account that exists must belong to the system program and hold
no data (a multisig's vault does). Someone who calls the program without the client can still send
their own redeemed Bin to such an address.

**The permanent-lock rule.** Tokens stay freely transferable, and redemption takes every one that is
outstanding. So the artwork stays in the vault for good if even one outstanding token can never be
brought to the redeemer:

- its holder will not part with it, at any price;
- its key is lost;
- it sits at an address, other than the reserve, that cannot send it on;
- it is behind a share that was burned, or that its holder froze for good
  ([FRACTION-KEEPER.md](FRACTION-KEEPER.md), Limits).

No instruction gets around that, for anyone, the admin included; v0 has no buyout or rescue (D2; proposal
in [BINS-D2-HOLDOUT-EXIT.md](BINS-D2-HOLDOUT-EXIT.md)). A token is therefore a chance to redeem, not a
claim that the artwork will be redeemed, and not title to it. The terms of every campaign must state
this rule before any token is distributed, and so must every page that says the artwork can be redeemed.

### 4.7 `retire_metadata_nft_and_reward()` (A1)

Intake of a Token Metadata NFT or pNFT. The permit is an ordinary §4.3 permit whose source is the
NFT's mint, and the receipt's address is `["bins-v1","receipt", mint]`, so each NFT can be retired
once per deployment. A mint and a Core asset never share an address, so one permit serves one
method.

**Profile.** Supported when all of these hold:

- The mint is a legacy SPL Token mint other than the reward mint, with 0 decimals and supply 1.
- Its metadata account is Token Metadata's PDA `["metadata", Token Metadata, mint]`, owned by
  Token Metadata, with the `MetadataV1` key.
- Its edition account is the PDA `["metadata", Token Metadata, mint, "edition"]`, owned by Token
  Metadata, with the `MasterEditionV2` or `MasterEditionV1` key. A print edition (key `EditionV1`
  at the same address) is refused: burning one needs its master edition's accounts, which this
  instruction does not take. Token Metadata itself refuses to burn a master edition that has
  printed copies.
- The signer owns a token account of the mint holding the token. It need not be the associated
  account.

The program does not read the token standard; Token Metadata's burn decides how to burn. For a
pNFT the caller passes its token record, and for a member of a verified collection the
collection's metadata account. Token Metadata checks both: it requires the token record to be
unlocked and decrements a sized collection's size. An unverified collection needs no account.

A `MasterEditionV1` is the original master edition of early 2021, which came with two printing
mints. Token Metadata burns one as it is when the metadata records a token standard. When the
metadata records none, as for NFTs from before token standards existed unless their update
authority set one, Token Metadata cannot tell what the NFT is (`CouldNotDetermineTokenStandard`)
and the intake fails with nothing changed. Token Metadata's `ConvertMasterEditionV1ToV2` turns the
edition into a `MasterEditionV2`; it needs no signature, but works only while both printing mints
have no supply. So for such an NFT the intake client sends the conversion before the intake
instruction, in the same transaction, and a failed intake undoes it. While either printing mint
has supply, the conversion fails, and so does the update authority's `SetTokenStandard`. The
client then refuses and names that mint: whoever holds those printing tokens must burn them first.

Signed by the permit's owner, in this order:

1. §4.4 step 1.
2. Checks the profile above and that the signer holds the token.
3. Burns through Token Metadata `BurnV1`, amount 1, with the owner as authority. Token Metadata
   burns the token and closes the token account, the master edition, the metadata and a pNFT's
   token record, and returns their rent to the owner. The program then checks the result from
   the accounts themselves: the mint's supply is 0, the edition account holds no lamports, and the
   metadata account is closed or starts with Token Metadata's `Uninitialized` key. Token Metadata
   keeps a metadata account open, holding only its uncollected protocol fees, when it has any.
4. §4.4 step 4.
5. §4.4 step 5, with method 2 and amount 1.

A delegate that has not locked or listed the NFT does not stop its owner's intake. Token Metadata
refuses to burn a locked NFT (its token account is frozen), a pNFT locked by its utility, staking
or locked-transfer delegate, or a pNFT listed through a sale delegate. The intake then fails and
nothing changes until the delegate unlocks it or the owner revokes the listing. Token Metadata's
burn takes no rule-set accounts, so a pNFT's rule set does not affect intake, also when its
delegate was approved and its lock set under that rule set. After the burn the mint account stays with supply 0, and its
mint authority is the closed edition's address; the update authority's attempt to mint it again
fails. The rent Token Metadata returns usually exceeds the receipt's, so the owner usually ends
with more SOL. That is measured, not promised, and shown apart from the reward (§1).

Not accepted: print editions, Token-2022 mints, compressed NFTs (they have no token or metadata
accounts and need Bubblegum, a separate adapter), and Token Metadata fungible assets, which have no
master edition (§4.8 takes those as tokens).

### 4.8 `create_token_permit(owner, amount, reward, deadline, terms_hash)` and `retire_tokens_and_reward()` (A1)

Also `revoke_token_permit()` and `replace_token_permit(amount, reward, deadline, terms_hash)` (A2).

Intake of legacy SPL tokens. A balance has no address of its own, so the permit is per owner and
mint, and the receipt's address comes from the permit: `["bins-v1","token-receipt", token permit]`.

**`create_token_permit`.** Admin-only. Requires intake not paused, an active Bin and campaign, a
legacy SPL Token mint (Token-2022 mints are refused), a mint other than the reward mint and not
a Token Metadata NFT's mint, amount > 0, reward > 0 and a deadline in the future. A mint is a
Token Metadata NFT's mint if its mint authority or freeze authority is its Token Metadata
edition address `["metadata", Token Metadata, mint, "edition"]` (master and print editions share
it). When Token Metadata creates an edition, it makes the edition both authorities of the mint. Creates revision 0
of the token permit at `["bins-v1","token-permit", campaign, mint, owner, revision]`, so each owner
can retire each mint once per campaign. `amount` is in the mint's raw units; a UI shows it with
the mint's decimals. Like §4.3 permits, token permits do not reserve budget.

**Corrections (A2)** work as in §4.3. `revoke_token_permit` revokes an unused token permit.
`replace_token_permit` revokes the latest unused revision and creates the next with a new amount,
reward, deadline and terms; the mint and owner stay, and the mint is checked again as at
creation. A different owner gets a token permit of their own. The receipt's address comes from
the revision that was used, and only one revision of an owner's chain can ever be used.

**`retire_tokens_and_reward()`.** Signed by the permit's owner. The owner is part of the permit's
address, so no other signer can use it. In this order:

1. §4.4 step 1.
2. Requires the permit's mint, which is not the reward mint and not a Token Metadata NFT's mint.
   This is checked again here because a mint's authority can turn it into an NFT after the
   permit was issued. Also requires a legacy token account of that mint owned by the signer (any
   account, not only the associated one) holding at least the permit's amount.
3. Burns exactly the permit's amount from that account with the owner signing (SPL Token `Burn`),
   then checks that the mint's supply fell by exactly that amount. If the account is now empty and
   its close authority is unset or the owner, closes it and returns its rent to the owner.
   Otherwise it stays open: tokens the owner held beyond the amount, dust someone sent after the
   permit, or another wallet as close authority cannot block intake.
4. §4.4 step 4.
5. §4.4 step 5, with method 3, the mint as source and the permit's amount.

A frozen token account cannot burn, so its intake fails and nothing changes; a mint's freeze
authority can therefore block a permit until its deadline. Fungible units have no identity: the
receipt records how many units were destroyed, not which, and a mint that still has a mint
authority can issue new units.

**Why NFT mints are refused here.** A plain SPL burn of an NFT burns only the token. Its
metadata and master edition stay, and its update authority can mint it again. This was shown in
LiteSVM against mainnet Token Metadata before the rule existed (2026-11-08). §4.7 retires NFTs
properly.

### 4.9 `return_unclaimed_bin()` (A3)

Permissionless. It requires:
- an active Bin, still in the vault;
- a closed campaign;
- nothing outstanding: the supply equals the reserve's balance (`TokensOutstanding`
  otherwise).

Then it sends the Bin asset to the recovery recipient fixed at activation. The account passed
must be that recipient (`RecipientNotAllowed`), so nobody chooses the destination at call time.
It checks the new owner, marks the Bin `returned` and emits `BinReturned`.

Before the close, the close itself handles a zero supply (§4.5). The disclosed rule, the same
for both: **if all outstanding reward tokens are burned or returned, the artwork returns to its
designated recovery recipient.** Nothing returns it while a single token is outstanding, and a
redeemed Bin has nothing to return.

## 5. Accounting invariants

Checked integer arithmetic only; no floating point.

- While the campaign is active: B = U + P, every term nonnegative, B = C.
- After close: U = 0, burned at close = the reserve balance at close (U plus any direct
  transfers), and cost = S' = the supply at that moment.
- Reserve balance >= U at every successful transition. Tokens sent to the reserve directly
  never increase U and never authorize rewards.
- Supply S = C - burned at close - D - E, where D is tokens burned by redemption and E is
  tokens holders burned themselves. Nothing can mint: the mint has no authority.
- Right after close, S = cost. Later holder burns and transfers to the reserve only lower the
  tokens outstanding, S less the reserve's balance, which is what redemption burns; it never
  exceeds the cost. After redemption, S = the reserve's balance: tokens nobody can move, usually
  none.
- Each Core asset and each Token Metadata NFT has at most one receipt and one payout per
  deployment. Each token permit has at most one, and of an owner's revisions for a mint at most
  one is ever used, so an SPL mint has at most one per owner.
- A permit's terms never change after creation. A revoked or used permit never pays. Of a
  source's (or an owner and mint's) revisions, only the latest can be unrevoked and unused (A2).
- A receipt's amount is what was destroyed: 1 for an asset or NFT, and for tokens the permit's
  amount, confirmed from the mint's supply.
- Retirement, payout and receipt succeed together. Redemption burn and Bin delivery succeed
  together. No caller can choose a cheaper cost or a different mint.
- The Bin asset leaves the vault only by redemption, burning every outstanding token, or to the
  recovery recipient fixed at activation when no token is outstanding (§4.5, §4.9). The admin
  can move reserve tokens only by the close burn. Nobody can change the vaulted artwork: it has
  no update authority (D7).
- A redemption burns at most the limit its signer gave (A3).

Example: C = 1,000. Three intakes of 25 each: U = 925, P = 75. Close: 925 burned, cost = 75.
A redeemer who assembles all 75 burns them and receives the Bin. Supply ends at 0.

## 6. Provenance and UI

Each campaign belongs to one Bin, and its receipts stay with that Bin after redemption and
after reward tokens change hands. Fungible balances do not keep a per-burn lineage.

The Bin's history head is a hash chain, not a Merkle tree:
`head = sha256("bitkoko-bins-v1" || prior head || receipt address || sha256(receipt data))`,
where receipt data is the Borsh encoding of the receipt's fields in §2's order (without
Anchor's 8-byte discriminator) and the sequence number increments by one. Receipts of every
intake method extend the same chain, in intake order. Readers check the ordered receipts
against the stored head. History lives in the Bin and receipt accounts, never in mutable
artwork metadata.

A Solana program cannot see its own transaction signature. A later indexer links receipts to
finalized signatures from chain history; a user-supplied transaction hash is never proof.

The preview shows the asset (or the token amount, in the mint's decimals), what a Core asset's
signer holds and that it moves to the owner first (§4.1), its permanent destruction, the exact reward, the Bin and its cost, the permit deadline, the terms and
estimated fees and rent, with any rent refund shown apart from the reward. Approval must bind the serialized
transaction message; a rebuilt transaction or new blockhash needs fresh approval. The harness
does not do this yet: `computeContentHash` in `src/capability-os/capability-runtime.ts` hashes
the swap parameters and simulated outcome, not the message architecture §3 requires. The UI
reports submitted, confirmed and finalized separately and never invents an outcome.

## 7. Acceptance criteria

These are requirements, not results. BINS-HANDOFF.md says which have run.

1. A full happy path with the real Metaplex Core program: activate, permit, intake, close,
   redeem, with every balance and counter checked.
2. A failure after the burn CPI rolls back the burn, the payout and the accounting.
3. A failed Bin transfer rolls back the redemption burn.
4. Rejected: a second intake of the same asset, a used or expired permit, the wrong owner,
   recipient, mint, reserve or program, a substituted Bin, intake past the budget, and assets
   with plugins or a collection.
5. Competing intakes cannot overspend U; two redemptions cannot both succeed.
6. Random instruction sequences keep every §5 identity, including after holder burns and
   tokens sent directly to the reserve.
7. The admin cannot withdraw art or reserve tokens outside §5's two exceptions, inflate supply,
   change a permit's terms in place, revoke or replace a used permit, change the Bin's cost, or
   use the pause to block redemption.
8. `close_campaign` arithmetic: cost = S' after holder burns and direct reserve transfers, the
   return when S' = 0, and the `close_after` rule for non-admins.
9. The history chain recomputed from the receipts matches the stored head; a changed receipt
   does not.
10. Compute units and transaction size measured for each intake method and for redemption. If
    the atomic transaction does not fit, reduce scope; never split destruction from payment.
11. (A1) Token Metadata intake: an NFT and a pNFT retired into the same Bin and history as a
    Core asset, with every balance checked; a verified collection member needs its collection
    and shrinks a sized one; a failure after the burn rolls everything back. Rejected: the wrong
    holder, substituted accounts, a wrong or missing token record, print editions, fungible Token
    Metadata assets, a master edition with prints, and a second intake of the same NFT.
12. (A1) SPL intake: exactly the permit's amount burned, confirmed from supply; leftover tokens,
    dust or a foreign close authority do not block intake; a failure after the burn rolls
    everything back. Rejected: a short balance; a substituted mint, account, permit or receipt;
    a frozen account; a used permit; token permits for the reward mint, a Token-2022 mint, a zero
    amount or a past deadline; and token permits or SPL intake for the mint of a Token Metadata
    NFT, pNFT or print edition, including a mint turned into an NFT after its permit. Real
    mainnet mints, copied byte for byte, behave the same: SPL mints retire exactly, a real
    Token-2022 mint and the mints of real NFTs and pNFTs get no token permit.
13. (A1) Budget, pause, deadline and close apply the same way to every intake method.
14. (A1) NFTs as wallets hold them: delegated NFTs and pNFTs and pNFTs with a rule set retire
    completely; locked NFTs and pNFTs and listed pNFTs are refused with nothing changed, and
    retire once released; a Token-2022 NFT is refused; real mainnet NFTs and pNFTs, copied byte
    for byte, retire completely, including ones with no recorded token standard and members of
    sized collections. The same holds for pNFTs delegated and locked under Metaplex's rule set
    (with Token Auth Rules), real ones included, and for the locked-transfer delegate. NFTs whose
    master edition is a `MasterEditionV1` retire as they are when a token standard is recorded,
    and otherwise once converted in the intake transaction; without the conversion, or while
    printing tokens are out, they are refused with nothing changed.
15. (Review, 2026-11-09) The vaulted Bin has no update authority, so it cannot be renamed or given
    a plugin; activation refuses a Bin whose update authority someone else holds; redemption
    refuses the deployment's own addresses and nothing is burned; `close_after` must lie ahead
    and at most a year away.
16. (A2) Only the upgrade authority initializes: refused for the admin-to-be, a stranger, another
    program's data account, a substituted program, a fake data account, a zero admin, a second
    call and an immutable program. The named admin, not the upgrade authority, runs the
    deployment. `init_config` through a real Squads v4 vault transaction, time lock included.
    Revoked and replaced permits of every kind never pay; an intake prepared against them fails
    with nothing changed; the new revision pays its own terms and its receipt names it; a used
    permit cannot be revoked or replaced and stays byte for byte; only the latest revision can be
    replaced.
17. (D2 Part 1) Redemption burns exactly the tokens outstanding: after holder burns and transfers
    to the reserve following the close, and in a fully paid campaign that was never closed, with
    the cost unchanged and the reserve untouched. Refused for a redeemer short of one token, with
    nothing outstanding (even for an empty account), and with a substituted reserve.
18. (A3) After the close with nothing outstanding, anyone returns the Bin to its recovery
    recipient. Refused while one token is outstanding, before the close, after a redemption or
    return, and with any other account as recipient. Activation refuses each of the deployment's
    own addresses as recovery recipient. A zero-supply close sends the Bin to a recovery
    recipient other than the admin, and refuses the admin's key in its place.
19. (A3) A redemption above its signer's limit is refused with nothing changed, including after
    intakes raised the amount past a quote read before redemption opened. A limit from an open
    quote stays good.
20. (A3) `init_config` refuses the upgrade authority as admin and a reward mint with decimals or
    a freeze authority. It accepts one whose mint authority is still live. The client builds and
    reads nothing for a deployment it was not given, and nothing after the program is upgraded
    to other bytes. It reports a funded address that holds no permit as no permit.

## 8. Boundaries and next gates

A small Anchor program owns the business logic and reuses Core, Token Metadata and SPL
operations. The harness
reaches it through the existing Gate via capability descriptors (architecture §10). No custom
signing, RPC or routing infrastructure.

Ethereum intake needs its own two-chain specification: a timeout on one chain cannot prove the
other chain's action did not happen, and no irreversible burn may depend on a cancellable
reward. ERC-1155 inventory, real fractional rights, multiple Bins, MPL-Hybrid and a factory
are separate proposals.

Before mainnet: verify the AZAT inventory and holder consent, define enforceable rights and
the marketing language, carry out D8 (upgrade policy), and obtain an independent audit. Nothing
in this document authorizes a production deployment, mint, burn or fund movement.

## 9. Decisions and open items

### 9.1 Decisions closed for v0 (2026-11-08)

- **D1.** An unfinished campaign must not lock the Bin forever. `close_campaign` burns the
  reserve and fixes the cost at the supply left (§4.5). Amended in step 2: the first version
  fixed the cost at P, which a single holder burn before close made unreachable.
- **D2.** One holder can block redemption. **Accepted by the owner on 2026-12-03 for the experimental
  launch, disclosed** on the Retire, Bin and Shares pages, the retire card and the docs. (At first it
  was accepted for the devnet pilot only.) Part 1 of the proposal (2026-11-10): redemption burns the
  tokens outstanding, so burned tokens and tokens sent to the reserve no longer block it (§4.6).
  Part 2, a sale, is not built.
- **D3.** Core-only intake in v0. Superseded by A1: Token Metadata NFTs and pNFTs and legacy
  SPL tokens are accepted too (§4.7, §4.8).
- **D4.** No reservations in v0. They return with cross-chain intake, where a reservation must
  become non-cancellable once the source-chain action starts. Amended by A2 (2026-11-10): an
  unused permit can be revoked or replaced by a new revision (§4.3); used permits and receipts
  never change.
- **D5.** Keep the receipt hash chain. The receipt page and indexer belong to the app round.
- **D6** (2026-11-09). The Core asset signer is emptied by the intake client, not checked by the
  program (§4.1). An on-chain check could see only SOL, not tokens or Core assets, and would
  change the instruction's accounts. Someone calling the program without the client can still
  strand their own holdings.
- **D7** (2026-11-09). Activation removes the Bin's update authority for good. Whoever held it
  could rewrite the vaulted artwork or add a plugin that made it permanently unredeemable; with
  none, nobody can change it, and the artwork's metadata is fixed from activation on.
- **D8** (2026-11-09), upgrade policy for mainnet, staged. Whoever can upgrade the program can
  rewrite every rule, so they effectively hold the artwork and the reserve. In stages:
  1. **At launch,** the upgrade authority is the vault of a Squads v4 multisig: 2 of 3 members on
     separate devices, a time lock of 7 days, and no config authority. Every approved upgrade
     waits on-chain for 7 days before it can run, so holders see it coming. Changing the
     members, threshold or time lock itself goes through the same wait.
  2. **The config admin** (pause, permits, early close) is a second Squads multisig with no time
     lock, so a pause stays fast. A pause never blocks redemption.
  3. **Once the Bin is redeemed or returned,** the upgrade authority is removed for good: there is
     nothing left to protect but the history.
  4. **The deployed program is a verifiable build** (`solana-verify`, registered with OtterSec's
     verify API), so anyone can match its bytes to the source.
  5. **A check confirms** that the program's upgrade authority is that vault, with the agreed
     members, threshold and time lock, before any campaign starts.

  Immutable at launch was rejected: the step 5k review found a high-severity bug after extensive
  testing, and an immutable program could never have fixed it.

- **D9** (A3, 2026-11-12). With no outstanding token, the Bin goes to a recovery recipient fixed
  at activation, never to an address chosen at call time.
  - **The rule, disclosed before anyone earns a token:** "If all outstanding reward tokens are
    burned or returned, the artwork returns to its designated recovery recipient."
  - It applies at the close (§4.5) and after it (§4.9).
  - The recipient is the depositor unless activation names another.
  - Leaving the Bin locked was rejected: it strands the artwork for good, as review 5u's F1
    showed. So was the admin as an automatic choice: it is not necessarily who deposited the
    artwork.

Also decided while freezing: one campaign per Bin, the Bin PDA is its own vault, `close_after`
lets anyone close a stalled campaign, a close that leaves no supply returns the Bin to the admin
(the recovery recipient since A3, D9), and
`init_config` is first-caller (§2, trust; superseded by A2: the upgrade authority initializes).

Decided in A1: a Token Metadata NFT uses the §4.3 permit and the receipt address keyed by its
mint; print editions are refused; SPL tokens get a permit per owner and mint fixing an exact
amount, and a receipt keyed by that permit; the reward mint can never be retired, and a Token
Metadata NFT's mint never as tokens; Token-2022 is
not accepted; an emptied token account is closed only when the owner may close it. One
deployment still holds one Bin, so v0.1 is a new deployment.

### 9.2 Integration with the existing harness (app round)

- Effects: add `BinIntakeEffect` and `BinRedeemEffect` to the `CapabilityEffect` union in
  `src/capability-os/types/effects.ts`, both `irreversibility: 'HIGH'` and
  `requiresSimulation: true`, alongside the existing `NFTMintEffect`.
- Capabilities: register `bin-intake` and `bin-redeem` in
  `src/capability-os/registry/capability-registry.ts`, the same way `swap-tokens` is.
- Decoding: architecture §3 makes decode IDL-driven and §10 invariant 3 says skills are data,
  so Gate step 1 should decode Bins instructions from the program's published IDL.
- Approval: hash the serialized transaction message (§6). The swap path has the same gap.
- Status: use the build plan's §3 vocabulary. Nothing reads `confirmed` without a finalized
  signature (invariant 6).

### 9.3 Open before any public campaign

- Not supported, each a separate decision: compressed NFTs (Bubblegum), Token-2022 tokens and
  NFTs, and print editions.
- The holdout exit (D2) for lost and unwilling holders. Part 1 is built (§4.6). Part 2, a
  reserve-price auction with pro-rata proceeds, is a proposal with a state machine and worked
  examples: [BINS-D2-HOLDOUT-EXIT.md](BINS-D2-HOLDOUT-EXIT.md). It first needs the product
  decision on whether the token carries a claim on sale proceeds, and a lawyer.
- Closed by A2 (2026-11-10): the first-caller `init_config`, and permits that could not be
  cancelled, corrected or issued again.

### 9.4 Known AZAT inventory facts

Checked 2026-11-08 with direct `eth_call` against Ethereum mainnet. Not a verified inventory:
transfer history, the second holder and the rights are unchecked.

- All 10 pieces sit on OpenSea's Shared Storefront, the ERC-1155 contract
  `0x495f947276749ce646f68ac8c248420045cb7b5e`, not on a Bitkoko contract.
- Every token ID encodes the creator `0x9ae1a004b11a0c7f605056ee2bbcc8e560419f96`.
- 9 token IDs return `totalSupply` 0, and the creator's `balanceOf` returns 1 for each. That
  reads like a lazy-minted token, but zero current supply does not show a token was never
  minted: their minting history is unverified until block numbers, raw RPC results and transfer
  history are recorded (corrected 2026-11-11).
- The token ID ending `…209217` returns `totalSupply` 1 and creator balance 0, so another
  wallet holds it.

## References

- [Core burn](https://www.metaplex.com/docs/smart-contracts/core/burn) ·
  [Core transfer](https://www.metaplex.com/docs/smart-contracts/core/transfer) ·
  [Token Metadata burn](https://www.metaplex.com/docs/smart-contracts/token-metadata/burn)
- Bitkoko architecture and invariants ·
  Current implementation status

External documentation checked 2026-11-08. Pin and verify dependency versions and deployed
program behavior during implementation.
