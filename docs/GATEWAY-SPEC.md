# Bitkoko Gateway: retirement addresses and balance statements (specification, draft v1)

Status: **draft for review**, 2026-11-17; revised by building it (§12) and by its reviews (§14 on). Deployed on Solana devnet
and Ethereum Sepolia only, for testing; nothing is on mainnet. The
plan (PROTOCOL-PLAN.md §6–§9) required this document to be reviewed before M2 (the Gateway on
localnet); M2 started with the review running in parallel, and nothing goes to a testnet before its findings are in.
- **The program:** `protocol/gateway/program/` (Anchor 0.32.1), tested end to end in `protocol/gateway/test-bed/`.
- **The encodings exist as code with tests:** `src/migration/gateway-encoding.ts` and
  `src/test/gateway-encoding.test.ts`.
- **Every test value in §10 was computed independently** with Python's `hashlib` from the layouts below.
- **The Bins side of rewards is out of scope here.** The remote-offer state machine and its accounting are
  amendment A5, specified before M4 (it was numbered A4 until the migrated-artwork profile was built under that
  name on 2026-11-27). This document defines only the statements A5 consumes.

## 1. Roles

| Role | What it does | Trusted for |
|---|---|---|
| **Holder** | Owns the Ethereum token, and sends it to a retirement address from their own wallet | Nothing |
| **Recipient** | The Solana wallet the retirement names; receives the successor or the reward | Nothing |
| **Route authority** | The creator: registers a migration route and approves each successor's metadata (§6) | The art and metadata of its own route |
| **Attesters** | Read Ethereum and sign balance statements (§4) | Ethereum facts, as a threshold |
| **Submitter** | Anyone who sends a claim to the Gateway; the result always goes to the recipient | Nothing |
| **Gateway** | A Solana program: checks statements, keeps the ledgers, mints successors | Code, under the D8 upgrade governance |

## 2. Supported source contracts

- **A source is accepted only from a reviewed contract.** The review looks for anything that could move tokens
  out of an address without its key: admin transfers, upgrades, blocklists, operator approvals granted by
  default, reassignment.
- **A contract with a privileged party can still be supported,** with that party named and disclosed as a trust
  assumption. The outflow rule (§4) turns any use of the power into a stop, never into a wrong payout.
- **v1 supports:**
  - **The OpenSea Shared Storefront** (`0x495f…7b5e`, chain 1), reviewed in
    PROTOCOL-PLAN.md §5 and `src/migration/shared-storefront.ts`.
    - **Privileged party:** OpenSea's Safe (`0xC669…657a`, 5 signatures). It can add a shared proxy, or repoint
      the proxy registry, and so move tokens out of any address.
    - **Checked on 2026-11-17:** no known Seaport address is a shared proxy.
  - **Other ERC-721 or ERC-1155 contracts** only after the same review. The review is recorded in the repo and
    referenced by the route or offer that names the contract.
- **Retirement here is a transfer to a derived address, not a supply burn.** ERC-1155 calls only a transfer to
  the zero address a burn ([EIP-1155](https://eips.ethereum.org/EIPS/eip-1155)).

## 3. The retirement address v2

```
preimage = "bitkoko-retire-v2"          17 bytes, ASCII
         | destination.genesis_hash     32   the Solana cluster's genesis hash
         | destination.gateway_program  32   the Gateway program ID
         | purpose.kind                  1   1 = migrate, 2 = reward
         | purpose.target               32   migrate: the Route account; reward: the remote offer account
         | recipient                    32   the Solana wallet
         | source.chain_id               8   big-endian
         | source.contract              20
         | source.standard               1   1 = ERC-721, 2 = ERC-1155
         | source.token_id              32   big-endian
                                       207 bytes
retirement address = sha256(preimage)[0..20], written with the EIP-55 checksum
```

**Properties:**
- **No known key.** The address is a hash output, so finding a controlling key is a search over 2^160.
- **Commits to the destination.** A retirement made for one cluster or one Gateway deployment cannot be claimed
  on another. The Gateway stores its cluster's genesis hash in `Config` at initialisation (a program cannot read
  it), and the app checks it against the RPC's `getGenesisHash` before showing any address.
- **Commits to the purpose and target.** A migration cannot be claimed as a reward, nor a reward under another
  offer. A remote offer account is unique per Bins deployment, offer and revision (A5 must keep it so).
- **Commits to the recipient,** so nobody can claim the result for another wallet. The holder's own Ethereum
  transaction is the link between the two wallets.
- **One address per (destination, purpose, recipient, token).** Everything it receives counts for exactly that.

**The app shows an address only when all of these hold:**
- the route is active, or the remote offer is funded, at a finalized Solana slot;
- the contract is reviewed;
- for a migration, the token is covered by one of the route's metadata sets (§6);
- for a Shared Storefront item sent by its creator, the transfer's `data` will be empty (data would overwrite the
  token's URI on mint).

### Retiring through the router (2026-11-22)

The app never sends a token straight to its retirement address. It sends it to the **retirement router**
(`protocol/gateway/eth/contracts/BitkokoRetirementRouter.sol`, one per source chain) with `safeTransferFrom`, and
`data = abi.encode(retirement address, deadline)`. In the same transaction the router forwards it to the retirement
address, or, when `block.timestamp > deadline`, reverts the whole transfer: the token stays with its holder.

- **Why:** an ERC-721 or ERC-1155 transfer has no expiry. A retirement signed while a route was open could be
  broadcast or included at any later time, after a "nothing arrived" statement had settled its migration (§8), and
  then never be claimable (Codex review of 1889b20, S1). With the router, a retirement lands by its deadline or never.
- **The deadline comes from the chains' clocks, never the user's computer** (which can be set to anything): it is
  the source chain's latest block time plus `retireDeadlineSeconds`, and the app offers the retirement only if it falls
  at least a tenth of the claim window before Solana's time now plus the claim window, the earliest a settlement could be
  accepted (the route is still open, so it closes no sooner). That is the same comparison the program makes (an Ethereum
  statement's block time against a Solana-counted cutoff), so it holds however the two chains' clocks drift; the tenth
  covers a clock's step (§24). The route is read at the clock's commitment (confirmed) and refused unless the RPC node
  answered it as of the clock's slot or later, so a route closed after the clock's reading is seen closed (§25). A deployment whose
  `retireDeadlineSeconds` leaves less than that tenth is refused. Just before the wallet signs, an approval whose deadline
  the source chain has reached is refused. `retireDeadlineSeconds` is a day on mainnet, against a seven-day window.
- **One way to retire.** `prepareRetirement` (`src/migration/retire-check.ts`) runs every check and returns the transaction
  only when all pass; `retirementStillSafe` runs them again just before the wallet signs, and refuses unless the transaction
  is that retirement's own bytes, field for field (§24). They are the only two that give out or take in a retirement's bytes;
  the encoder is not exported, though its pieces are (`routerData`, `retirementAddressFor`, for tests), so bytes assembled
  from those by hand pass neither check. The app's Gate sends only the bytes `retirementStillSafe` passed, and hands the wallet
  a frozen copy of exactly the fields the approval's hash covers (§25).
- **A plain `transferFrom` to the router is lost.** It skips the receiver hook, so the router never learns where to send the
  token, and it has no owner and no rescue. The app only ever uses `safeTransferFrom`.
- **The router** has no owner, storage, approvals or upgrade; it never holds a token past the call that delivered it,
  and moves only that token, from itself, to the address the sender named. It refuses an empty or malformed
  destination, the zero address, itself, and batches of several tokens. One-token batches that a token contract
  delivers through the single-token hook are forwarded like any transfer.
- **The app trusts one build:** before every retirement it compares the deployment's router code with
  `RETIREMENT_ROUTER_CODEHASH` (`src/migration/retirement-router.ts`; solc 0.8.38, EVM cancun, optimizer off, pinned
  in `protocol/gateway/eth/foundry.toml`). `npm run deploy:router` deploys that build and checks it.
- **Never send a token by hand straight to a retirement address.** It counts if it lands while its migration is registered and
  not settled, because attesters read the balance. But it has no deadline, and nothing checks first that it can be claimed:
  if the migration was never registered before the route closed, or is settled, it has no successor and cannot come back.
- **Shared Storefront copies are minted first** (Codex review of 31012d2, C1). A creator "holds" the copies of their
  token they have not minted yet, and a transfer of them mints them inside itself with the transfer's data, which the
  Storefront keeps as the token's URI: the router's destination and deadline would replace the token's metadata link
  on Ethereum. So the app never sends a retirement that could mint, fully or partly. It reads how many copies the
  holder could still mint (`balanceOf`, which adds a creator's unminted supply, less `balanceOfBatch`, which the
  Storefront does not override) and, while any can, refuses the retirement and offers `migration_mint_first`: the
  creator mints the whole rest of the edition into their own wallet with empty data, which leaves the URI as it is,
  and the Gate checks afterwards that the URI is unchanged and nothing is left to mint. Only then is the retirement
  offered, and it moves copies that exist. The whole rest, not only the copies to retire (Codex re-review of c791668,
  C2): a check made before signing goes stale if a copy leaves the wallet before the retirement lands, and with
  supply left the Storefront would mint the gap inside the retirement. With none left, that mint exceeds the supply
  and the retirement reverts whole, so the URI cannot change. (`src/migration/storefront-mint.ts`; proven on the
  Storefront compiled from its verified source, for full and partial lazy mints and for that race, in
  `router.gateway.test.ts` and `creator-gate.gateway.test.ts`.) A holder who is not the creator can never mint, so
  nothing changes for them.

## 4. The balance statement v1: the only thing attesters sign

```
statement = "bitkoko-eth-balance-v1"   22 bytes, ASCII
          | chain_id                     8   big-endian
          | contract                    20
          | standard                     1   1 = ERC-721, 2 = ERC-1155
          | token_id                    32   big-endian
          | holder                      20   the retirement address
          | quantity                     8   big-endian; ERC-721: 1 if ownerOf(token) = holder, else 0
          | block_number                 8   big-endian
          | block_hash                  32
          | block_timestamp              8   big-endian, seconds
          | next_block_timestamp         8   big-endian; 0 unless stated (§7)
                                       167 bytes
digest = sha256(statement); each attester signs the 32-byte digest with ed25519
```

**Why a balance and not a transfer:**
- **A retirement address can only gain tokens, unless a privileged party moves them** (§2: reviewed contracts, no
  known key). With the outflow rule below, its balance at a finalized block is everything ever retired to it, and
  it never decreases.
- **That one fact covers:**
  - batches and partial transfers;
  - several transfers to the same address;
  - the "nothing qualifying arrived" proof (§7);
  - a later change of proof provider, since any provider proves the same state, so the ledgers (§5) need no
    transfer identity.
- **Transfers still matter for people:** the app shows them as evidence, and anyone can list them from the
  address. They are not what the Gateway counts.

**What an attester must do before signing:**
1. **Pick a block final on both providers.** `block_number` must be at or below the lower of the two providers'
   `finalized` blocks.
2. **Read everything from two independent RPC providers, and sign nothing unless they agree** (Codex review G4):
   the block's hash and timestamp, the balance at it, and the outflow search (step 6) each come from both. A
   disagreement, or either provider failing, signs nothing. One faulty provider can stop a statement but cannot
   shape one. Independence is operational: different URLs on the same upstream are not two providers.
   The service does not start with two URLs of one company, and clients do not count such an attester. Every way of writing
   this machine is one provider (loopback names and addresses, `0.0.0.0`, IPv4 inside IPv6, trailing dots), allowed only for
   the local chain 31337; a company's other domains are folded in where they are known (§24). Names are looked up at the start
   and again at every look at what the providers can do: a name any of whose addresses is this machine is this machine
   (`localtest.me`, `lvh.me`, `127.0.0.1.nip.io`), and `127.` counts only in an address (§25). This machine's addresses are
   loopback and every address on its network interfaces, its LAN and public ones too, and each connection to a provider must
   end on this machine exactly when the provider did at the start (§26). It cannot see two companies that resell one upstream,
   one company behind two unrelated names, or this machine's node reached through address translation (a cloud's public
   address, a container's own): that is the operator's to know.
3. **Read the balance at that block,** from both providers.
   - ERC-721: `ownerOf(token_id)`, where a revert counts as 0 (a provider failure does not).
   - ERC-1155: `balanceOfBatch([holder], [token_id])`, which must fit in 64 bits. Not `balanceOf`: on the Shared
     Storefront that adds the copies not minted yet for whoever has the token's creator role, and a creator can give that
     role to a retirement address (§18, E1). `balanceOfBatch` counts minted copies only. A source's review (§2) checks that
     it does.
4. **For a statement used as a deadline proof (§7),** also read the next block, from both providers, and sign only
   if that block is final on both and after the deadline.
5. **Refuse any contract that is not on the reviewed list.**
6. **The outflow rule.** Sign nothing about a holder address that has ever sent this token.
   - **How:** check that no `Transfer`, `TransferSingle` or `TransferBatch` log of the contract names the holder as
     `from` for this token, from the first transfer into the address up to the finalized block at signing time
     (not only up to `block_number`, so a later move is caught too).
   - **Where a service starts looking** (`fromBlock`): the block that created the contract, or 0, so every privileged
     move of every copy is inside the search. A block final before the first route opened is not enough: the program accepts
     a collection whose key was known before its route, and with it the retirement address, so a privileged move out of that
     address could come before the route (§24). The service does not start unless both providers say the contract had no
     code at the block before `fromBlock` and has code at `fromBlock` (0 needs no check): a provider that answers "no code"
     for old state it does not keep answers so at both, and is refused (§25). A statement about a block before `fromBlock` is refused, and
     the service neither starts nor calls itself healthy while `fromBlock` is after either provider's finalized block (§23).
   - **Both providers must show one.** A log only one of them returns is a disagreement (step 2): nothing is signed and
     nothing is recorded, so a faulty provider cannot stop a migration for good (§18, E2).
   - **Why:** only a privileged party (§2) can make such a log. Its existence means the monotonic basis is broken.
   - **What happens:** the attester signs nothing, raises an incident, and every claim and release for that address
     waits for a human resolution. A broken retirement can delay a claim, but it can never pay out or release on
     false grounds.

**What the Gateway checks for every statement:**
1. **At least `threshold` distinct attesters from `Config` signed the digest.** The signatures are ed25519
   precompile instructions in the `record_statement` transaction, which stores the statement at its digest; claims
   then read the record (§12). The Gateway finds them through the instructions sysvar and
   checks that each one's data offsets point inside that instruction, at the expected key, message and
   signature.
2. **The statement is about this claim:**
   - `chain_id`, `contract`, `standard` and `token_id` equal the claim's source;
   - `holder` equals the retirement address the Gateway recomputes from its own `Config` (genesis hash, program
     ID) and the claim's purpose and recipient.
3. **The version tag** is one the Gateway accepts.
4. **Its block's time has come on Solana** (2026-12-03, §20). A statement about a block whose timestamp is after Solana's clock
   is refused (`StatementFromFuture`): attesters sign about finalized blocks only, so no true one is. If Solana's clock ever
   ran behind a final block, the statement would wait for it.

**The Gateway cannot check finality or the block hash.** That is the attesters' duty, and the reason for a
threshold. The statement carries the block hash so anyone can check it afterwards.

## 5. Migration claims

**A migration is registered before its original is retired** (Codex re-review R1, R2). `reserve_migration(route,
recipient, token, approved metadata and proof)`, paid by anyone while the route is open and not paused:
- recomputes the retirement address from this Gateway, the route, the recipient and the token, and creates its
  `MigrationLedger` (claimed 0, not settled); the route counts it in `pending`;
- checks the successor's metadata the way the claim will: the leaf against the approved set's root, the name ≤ 64
  and URI ≤ 200 UTF-8 bytes, the proof ≤ 24 nodes, the three together ≤ 600 bytes (so a one-copy claim fits a
  transaction), and the token's copy limit. A metadata set is a root over
  leaves, so approving one cannot check what is inside; registering does, so a registered migration cannot fail its
  claim on metadata.

**A claim needs a registered migration:** its ledger must exist, for this route, recipient and token, and not be
settled. The registered migrations are therefore the complete set of entitlements: one made after the route closed
cannot be registered, and the app never offers a retirement before registering it.

**Accounts (seeds start with `b"bkgw-v1"`):**
- `Config`: admin, genesis hash, attester keys, threshold, accepted versions, release delay (§7).
- `AttesterChange` (§9): the attester set the admin proposed, while it waits. One at a time.
- `Route`:
  - the source contract, and the creator filter for shared contracts;
  - the Core collection;
  - the route authority, and the metadata authority (a Solana key);
  - the per-token copy limit (ERC-721: 1; Shared Storefront: the maximum supply encoded in the token ID);
  - status (active, paused).
- `MetadataSet` (§6): a Merkle root under a route. Sets can be added, never changed or removed.
- `MigrationLedger`, keyed by the retirement address: the copies claimed so far.

**`claim_migration(recorded statement, recipient, count, metadata, proof)`:**
1. **Check the statement** (§4) with purpose `migrate` and target this route. It was recorded with
   `record_statement`, under the current attester set (§12). Its block is at most six hours old by Solana's clock
   (`MAX_STATEMENT_AGE`, `StatementExpired`), so nothing signed before an outflow (§4) stays claimable for longer. The
   time is inside what the attesters signed: recording the statement again, under this set or a later one, does not
   renew it. Someone who claims later asks for a new statement, which the attesters sign only if the rule still holds.
2. **Check the count:** `ledger.claimed + count ≤ min(statement.quantity, route's per-token limit)`, with `count`
   from 1 to 10.
3. **Check the metadata:** its leaf (§6) proves against one of the route's metadata sets.
4. **Mint `count` Core successors** to the recipient in the route's collection. Then add `count` to
   `ledger.claimed`.
5. **Partial claims are allowed.** The rest stays claimable by anyone, for the same recipient. A ledger entry
   never expires.

**Each successor carries:**
- **Name and URI** from the approved metadata, locked with ImmutableMetadata.
- **AddBlocker,** so no authority-managed plugin can be added later.
- **Attributes**, written by the Gateway at creation:
  - `bitkoko.spec` = `gateway-v1`;
  - `bitkoko.source_chain`, `bitkoko.source_contract`, `bitkoko.source_standard`, `bitkoko.source_token_id`;
  - `bitkoko.retirement_address`;
  - `bitkoko.statement_block` and `bitkoko.statement_block_hash`;
  - `bitkoko.metadata_sha256`;
  - `bitkoko.copy` (1 of N).
- **Royalties** inherited from the collection (§8).
- **Every plugin's authority is None,** so nobody, the creator and the Gateway included, can change or remove it.
  The real Core program refuses a renamed successor, changed provenance, and moving a successor out of its
  collection (`protocol/gateway/test-bed/route-collection.gateway.test.ts`).

**The Gateway has no instruction that adds, updates or removes plugins or external plugin adapters** on a route
collection or a successor after creation. The migrated-artwork profile
([BINS-MIGRATED-ARTWORK-PROFILE.md](BINS-MIGRATED-ARTWORK-PROFILE.md)) depends on that.

## 6. Routes and metadata approval

**Registering a route.** The creator signs a text message with their Ethereum key (EIP-191 `personal_sign`):

```
Bitkoko Gateway route authorization v2
Source chain: <chain id, decimal>
Contract: <EIP-55 address>
Creator: <EIP-55 address>
Solana cluster: <genesis hash, base58>
Gateway: <program ID, base58>
Collection: <base58>
Creator's Solana wallet: <base58>   (signs the registration; alone can close the route)
Collection name: <text>
Collection metadata: <URI>
Collection metadata sha256: <hex, 64 characters>
Royalties: <basis points, decimal> to <base58>   (or: Royalties: none)
Collection update authority, until sealed: <base58>   (the route PDA)
Metadata authority: <base58>
Nonce: <decimal>
```

No field may contain a line break. The collection's name, URI and royalties are what marketplaces show and pay
(PROTOCOL-PLAN §18). The royalties are locked at creation and the name and URI at sealing, so the creator signs
them here. The route PDA is the collection's update authority until the route is sealed, and mints as it (§8). v1 named the
creator's wallet as the update authority; v2 says what the creator now authorizes.

- **The Gateway checks it on chain.** It rebuilds this exact text, hashes it as EIP-191 does
  (`keccak256("\x19Ethereum Signed Message:\n" + length + text)`), recovers the signer with `secp256k1_recover`,
  requires a low-S signature, and compares the result with `Creator`.
- **What proves the creator owns the source:**
  - **Shared Storefront:** the creator is encoded in each token ID. A route with creator X accepts only token IDs
    whose top 160 bits are X, and the Gateway checks that from the token ID itself.
  - **Another reviewed contract:** the Gateway admin registers the route after the review, which records why
    `Creator` speaks for the contract. `owner()` is not assumed to mean creator.

**Approving metadata.**
- **The leaf:**

  ```
  leaf = "bitkoko-metadata-v1"         19 bytes, ASCII
       | route                         32
       | chain_id | contract | standard | token_id   61   as in §4
       | sha256(name)                  32
       | sha256(uri)                   32
       | content_sha256                32   sha256 of the metadata JSON stored at the URI
                                      208 bytes
  leaf hash  = sha256(0x00 | leaf)
  inner node = sha256(0x01 | smaller child | larger child)
  ```

  An odd node is carried up a level unchanged.
- **Adding a set:** the route's metadata authority adds a `MetadataSet` (a root over leaf hashes) with its
  signature. Sets are append-only, so an approval cannot be withdrawn after a holder relied on it.
- **The app shows a migration address only for tokens already covered by a set.** A holder therefore never
  depends on a future approval.
- **The media is stored permanently** (Arweave, through ArDrive Turbo; Irys stopped storing on Arweave on 1 November 2026) before its set is added. `content_sha256` is the
  hash of the stored JSON, which names the stored media.
- **The JSON follows the Metaplex token standard,** as Solana's marketplaces and wallets read it: `name`,
  `description`, `image`, `attributes` as `{trait_type, value}` strings, `properties.files` with each file's `uri`
  and `type`, and `properties.category`. The source's traits are kept; `Migrated from`, `Source contract` and
  `Source token ID` are added. The app builds it with `successorMetadataJson` and refuses to propose a set with any
  JSON that fails `metadataJsonProblems` (`src/migration/marketplace-readiness.ts`). The name in the JSON equals the
  name in the leaf.

## 7. Statements for rewards (consumed by Bins amendment A5)

A remote offer fixes a token, an amount and a deadline, and its retirement address uses purpose `reward` with
the offer as target. Because the address's balance only grows, exactly one of these two statements can be proven
for an offer.

- **Settle:** a statement with `quantity ≥ amount` and `block_timestamp ≤ deadline`.
- **Release:** a statement with `quantity < amount` and `block_timestamp ≤ deadline < next_block_timestamp`,
  meaning the last block at or before the deadline.

Under the monotonicity of §4, a block at or before the deadline with enough tokens and a last-such block without
enough cannot both exist.

**Durability, and the cost of a false release:**
- **A settlement is final, has no expiry, and pays the offer's recipient.** Anyone can submit it.
- **Not built.** `Config.release_delay` is stored for A5 and no instruction reads it. It protects no migration.
- **A release takes effect only after `Config.release_delay`** (proposed: 7 days). Until then, a settle statement
  cancels it: monotonic balances make it proof that the release statement was false.
- **What a false release costs:** the honest retirer's reward is released only if no settle statement reaches the
  Gateway within the delay. That is the attester risk §9 bounds.
- **A partial transfer below the amount does not qualify,** and is released like no transfer. The app always
  sends the exact amount in one transaction and warns before signing.

A5 must keep every remote offer funded until it is settled or released, and must block redemption and the
zero-outstanding return while any remote offer is unresolved (PROTOCOL-PLAN.md §9).

## 8. Successor collections and the vault

**Who holds a route's collection: the route.** The route PDA is the collection's update authority until the route
is sealed, and the Gateway mints as it. Whoever holds that authority can remove any delegate, hand the collection to
someone else or attach an Oracle that vetoes transfers (AddBlocker does not stop external plugin adapters). Any of
those after a holder retired on Ethereum, but before they claimed, would leave the original gone and no successor
(Codex review G3). Only this program can act as the route, and it has no instruction that does any of them. (Until
2026-11-21 the creator's wallet held the collection and the Gateway minted as its Update Delegate, which left
exactly that risk.)

**The collection is created by the creator's wallet,** in the `register_route` transaction, with:
- the route PDA as its update authority;
- the name and URI from the route message (§6), whose JSON (`name`, `description`, `image` on Arweave) is the
  collection page marketplaces show;
- Royalties as the route message says: no rule set, authority None, the named Solana wallet as the only creator
  (100%). Successors inherit them, and nobody can change them;
- AddBlocker, authority None, last. No Update Delegate: a delegate could mint or change the collection.

`register_route` reads the collection and refuses any other shape (`routeCollectionStatus` in
`src/migration/route-collection.ts` is the same check, off chain). The creator's Solana wallet signs the
registration and is recorded as the route's `collection_authority`: the one wallet that can close it.

**What nobody can do while the route is open,** proven against the real Core program: mint outside the Gateway,
rename the collection or change its URI, change a successor, attach a transfer veto, or take the collection. The
trade-off: marketplace creator tools that ask the update authority's wallet to sign (claiming a collection page)
cannot be used for a route collection. After sealing nobody could use them anyway.

**Closing, settling and sealing.**
- **`close_route`** (the route's `collection_authority`): nothing new can be registered from then on, so no new
  retirement is offered. Irreversible. Registered migrations stay claimable for as long as they are unsettled.
- **The claim window:** `Config::claim_window` seconds after the close, at least seven days on mainnet (`init_config`
  refuses less when the genesis hash is mainnet's). A pause cannot eat it: resuming restarts it.
- **Settling a registered migration** (Codex re-review R1). A ledger is settled when nothing more can be claimed
  for it: by the claim that reaches the token's copy limit (an ERC-721's one copy), or by **`settle_migration`**
  (anyone, never while the route is paused): a statement the current attesters signed about a block whose timestamp
  is at or after `max(closed_at, resumed_at) + claim_window` (the same window as sealing), and not after Solana's clock,
  shows the retirement address holding no more than was claimed. So nothing settles before the window has passed, even on
  a signature about a block that does not exist yet. Asking for it, the client
  sets `settle: true`, so an attester signs a statement saying 0 arrived (§13). A retirement with something left to
  claim cannot be settled (`UnclaimedBalance`): anyone can claim it for its recipient first, since successors go only
  to the recipient the address commits to. An attester outage or an absent holder delays sealing; it never strands a
  registered migration.
- **`seal_route`** (anyone, once `now ≥ max(closed_at, resumed_at) + claim_window`, the route is not paused, and
  `pending == 0`): the route hands the collection's update authority to the **sealed authority**. After that nobody
  can mint, rename or attach a veto, and holders still move their pieces freely (tested).

```
sealed authority = sha256("bitkoko/sealed-authority/v1") read as a public key
                 = 6aGDizjvzL3tU286NaHCpBxfoDUzTgmB4mt8mRycRFdr
```

- **Nobody can sign as it.** The point is off the ed25519 curve, so no private key exists for it. A program could
  sign for it only by finding a SHA-256 preimage.
- **Anyone can delay sealing, at their own cost.** Registering is open to everyone, for any recipient, and each
  registration has to be settled before the route seals. One costs whoever makes it about 0.0018 SOL of rent, and settling
  it about 0.0022 SOL for the recorded statement and one run of the attesters. It stops no migration, claim or trade, and
  nobody gains by it, so v1 accepts it (§20, L-1). If it is ever done at scale, `settle_migration` can be upgraded to give
  an empty registration's rent to whoever settles it, with no change to any account.
- **What is guaranteed, and what is not.** A migration registered before the close and retired through the app (the
  router, §3) is either claimable until it is claimed, which sealing waits for, or its retirement never reached
  Ethereum and its token is still with its holder. Not protected: a token sent by hand straight to a retirement
  address with no deadline that lands after its migration was settled, and a retirement never registered before the
  close (it has no ledger, so it cannot be claimed). The app makes neither.

**Successors trade like any Core asset.** Neither AddBlocker nor sealing stops an owner from adding the
owner-managed Freeze and Transfer Delegates that marketplaces list with, or a marketplace from selling under
them. The test bed proves it against the Core program (`protocol/gateway/test-bed/marketplace.gateway.test.ts`).

Bins vaults a successor only under the profile in
[BINS-MIGRATED-ARTWORK-PROFILE.md](BINS-MIGRATED-ARTWORK-PROFILE.md).

## 9. Trust and failure

**A privileged party on the source contract** (§2: on the Shared Storefront, OpenSea's Safe) could move a retired
token out. The outflow rule stops statements about that address, so it can never support a false release. But:
- a successor already minted would then have an Ethereum original back in circulation;
- the public checker flags that address.

This is disclosed for each contract that has such a party. A successor not minted yet cannot be claimed on an old statement:
it expires six hours after its block (§5). Within those hours the admin's pause is the stop: it takes effect at once, and by the
time the route resumes the statement has expired.

**A compromised attester threshold can fabricate statements.** The program reads no Ethereum block: it counts signatures. On
mainnet it refuses a threshold below two (`MainnetThresholdTooLow`), so no single key can prove a retirement. The bounds:

| Attack | Bounded by |
|---|---|
| Fabricated migration | Mints successors only for tokens in the route's metadata sets. The copy limit holds for each retirement address, so it bounds nothing here: whoever fabricates statements can name as many recipients as they like. Public: anyone can find successors whose retirement address holds nothing. |
| Fabricated settlement | Pays at most each funded remote offer's reward, once. |
| False release | Cancelled by any settle statement within the release delay. |

**Why the program has no total per token.** One would cap the fakes of a token at its supply. It would also let a fake
take the place of the original's real holder, whose claim would then be refused for good. Without it a real retirement
can always be claimed, and the Check page tells the two apart on Ethereum.

**A compromised admin.** The admin has no time lock, so that a pause works at once. What it can do at once is therefore
limited by the program:
- **`set_attesters` only tightens.** It removes attesters or raises the threshold: every key is already one, and no fewer
  must sign. That is what a leaked key needs. Anything else is refused (`AttesterChangeMustWait`).
- **A new key or a lower threshold waits out the claim window,** at least seven days on mainnet. `propose_attesters` puts the
  new set on chain, where the app shows it (`AttesterChange`, one at a time). From `effective_at` anyone can apply it. The admin can
  withdraw it. If the attesters changed meanwhile, it can no longer be applied (`AttesterChangeOutdated`), so a key removed
  while it waited does not come back with it.
- **The answer to a hostile proposal** is an upgrade, by the other multisig. Its time lock must be shorter than the claim window,
  and is (24 hours by default, `RELEASE_TIME_LOCK`). Until then every registered migration can still be claimed.
- **What is left:** it can pause every route, withdraw every honest proposal and remove attesters for as long as it holds the
  admin, which stops claims and loses none, and add sources, which changes no existing route. No instruction changes the admin, so replacing it takes an upgrade too.

**On mainnet there are two multisigs,** not one: the upgrade authority's, with the time lock, and the admin's, without
(`protocol/gateway/deploy/release.ts`, rehearsed with `npm run release:rehearsal`).

**Further mitigations before mainnet:**
- independent attesters on separate infrastructure and separate RPC providers;
- keys in a KMS or HSM;
- per-route and per-day limits in `Config`;
- a public checker that recomputes every successor's address and reads Ethereum.

**Other failures:**
- **Attesters or Solana unavailable:** claims wait. Nothing expires: ledgers and settlements have no deadline,
  and a release needs a statement.
- **A reorganisation on Ethereum:** only finalized blocks are attested.
- **Versioning:**
  - A new address or statement version uses a new domain tag.
  - The Gateway keeps accepting every version that has addresses in use, so a retirement made under an older
    version is never orphaned.
- **Another proof provider later** (such as Wormhole Queries, if it becomes production-ready for Solana): it must
  prove the same balance statement. The ledgers are keyed by the retirement address, never by the provider, so
  switching cannot double-count.

## 10. Test values

Inputs:
- genesis hash: devnet `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`
  (`ce59db5080fc2c6d3bcf7ca90712d3c2e5e6c28f27f0dfbb9953bdb0894c03ab`);
- Gateway program: 32 × `0x11`;
- target: 32 × `0x22`;
- recipient: bytes 0 to 31;
- chain 1;
- contract: the Shared Storefront;
- standard: ERC-1155;
- token: AZAT #2 (`…836993`).

| Value | Result |
|---|---|
| Retirement address, purpose migrate | `0x459a13b3a71875cbbe10c6cd4a6e7a1d38b3cf11` |
| Retirement address, purpose reward | `0x70eec415f0d6234866c9197ec5e12cbd26526d0c` |
| Balance statement digest (holder = the migrate address, quantity 1, block 26435049, hash 32 × `0xab`, time 1794921923, next 0) | `0xbb87a71d3f3fc64d79d8df1e29d35d89774ef19bd477f33c30c79914519dbad6` |
| Metadata leaf hash (route = target, name `AZAT #2`, URI `https://arweave.net/example`, content 32 × `0xcd`) | `0x2c5a9ccc513bae2c0c5280a52b8a33763adf09fc35b7aa3b6680fa137ea64984` |
| Root of that leaf and sha256(0x00 \| "other") | `0x5550a78356ba4aad308c2672559d685b2e35262aa2c86d5dad1c29aebb462d57` |
| Sealed authority | `6aGDizjvzL3tU286NaHCpBxfoDUzTgmB4mt8mRycRFdr` |

## 11. Questions for the review

1. **Is a balance statement enough?** Is the balance at a retirement address, together with the outflow rule (§4),
   a sufficient basis for both entitlement and release? An inflow-based statement (the sum of transfers in by the
   deadline) would survive a privileged outflow, at the cost of complete log queries.
2. **The Shared Storefront's privileged party:** is OpenSea's Safe acceptable as a disclosed trust assumption for
   AZAT, given the outflow rule?
3. **The threshold and delay:** k of n attesters, and a 7-day release delay. What minimum would you accept for
   mainnet?
4. **Gateway-held collections:** decided 2026-11-21. The route PDA holds its collection until it is sealed (§8), and Bins
   vaults only sealed ones.
5. **Successor provenance:** should it live in Attributes, as proposed, or in a locked AppData plugin?
6. **The count limit:** is 10 copies per claim, bounded by the route's per-token limit, right for ERC-1155
   editions? Measured in M2: ten copies fit in one transaction when a metadata set holds at most 128 pieces (eight
   copies for 1,024), and take about 511,000 compute units.
7. **Marketplace collection pages:** decided 2026-11-21. Solana marketplaces' creator tools work from the update authority
   wallet, which is the route PDA (§8), so they cannot claim a route collection's page. In exchange, no creator can veto
   the transfers of an open route's pieces.

## 12. What building M2 changed (2026-11-18)

The program in `protocol/gateway/program/` implements §3 to §6 and §8. Building and testing it changed five things.
`npm run test:gateway` checks each one against the real Metaplex Core program.

1. **The signatures are recorded first, in a transaction of their own.**
   - **Why:** measured, a claim that carried its own signatures does not fit in Solana's 1,232-byte transaction.
     With 2 signatures and a proof for a 16-piece set, one copy took 1,202 bytes. With 3 signatures, not even one
     copy fit.
   - **Now:** `record_statement` checks the ed25519 signatures (§4) and stores the statement in a
     `RecordedStatement` account at `[prefix, "statement", digest]`. Then `claim_migration` reads that account.
     This is how Wormhole posts its signed messages on Solana.
   - **Limits measured:**
     - one record carries up to 6 attester signatures;
     - one claim carries up to 10 copies when a metadata set holds at most 128 pieces;
     - ten copies take about 511,000 of the 1.4 million compute units, and 62 of a transaction's 64 instructions. The
       app claims at most eight at once (§17).
   - **Replacing the attesters:** `Config` counts attester sets (`attester_epoch`). A statement recorded under a
     replaced set can no longer be used, so removing a compromised key also removes what it signed. Honest
     statements are simply signed and recorded again.
2. **Reviewed contracts are accounts.** The admin adds a `SourceContract` at `[prefix, "source", chain ID, contract]`,
   with the sha256 of its review record (§2) and its kind:
   - **ERC-721:** one copy per token;
   - **ERC-1155:** a fixed copy limit per token;
   - **creator-encoded ERC-1155** (the Shared Storefront): the creator and the maximum supply are read from the
     token ID (§6).

   A route on either of the first two kinds also needs the admin's signature. A Storefront route needs only the
   creator's.
3. **`register_route` rebuilds the authorization from the collection itself.** The program reads the name, URI,
   update authority and royalties from the Core account and signs nothing that it read elsewhere. It also requires:
   - the creator's Solana wallet to sign, so a route can never name a wallet nobody controls. It is recorded as the
     `collection_authority`, the one wallet that can close the route. The collection's update authority must be the route
     PDA (§8; the creator's wallet held it until 2026-11-21);
   - an empty collection;
   - exactly the plugins of §8, with no external plugin adapter. Unknown plugin types are refused too.
4. **No claims while an external plugin adapter is attached to the route collection.** An Oracle can veto every
   transfer (§8), so the Gateway does not mint into a collection where holders could not move their pieces.
5. **Successor addresses are derived:** `[prefix, "successor", retirement address, copy number]`. Anyone can find
   every successor of a retirement address without an index.

**Smaller choices:**
- **Attribute formats:** addresses with the EIP-55 checksum, the token ID in decimal, the block hash as `0x` hex.
  `bitkoko.copy` reads "k of N", where N is the per-token limit.
- **Limits:** names up to 64 bytes, URIs up to 200, proofs up to 24 levels.
- **Statement versions** are fixed in code: the program builds v1 statements itself, so a new version is a
  program upgrade.

## 13. The attester service (2026-11-19)

Each attester runs `protocol/gateway/attester/` against its own Ethereum providers. The browser or a relayer
collects the signatures with `collectStatement` in `src/migration/attester-api.ts`. On local chains only so far.
Four rules go beyond §4; the reviewer should check them:

1. **An attester derives the holder itself.** A request names a retirement (the route, the recipient, the
   contract, the token), never an address. The attester computes the retirement address (§3) for the one Gateway
   deployment it serves: its program ID and cluster genesis hash. So it never signs about an address someone may
   hold a key for, where the outflow rule would mean nothing.
2. **It does not sign "nothing arrived" for a migration unless asked to settle.** A quantity of 0 cannot be claimed
   on. The usual cause is a transfer that is not final yet, so the attester says that instead of signing. A request
   with `settle: true` is for `settle_migration` (§8), which needs exactly that statement, and is signed. Rewards (§7) need zero
   statements, so this changes with A5.
3. **An incident is kept.** The first time the outflow rule fires, the attester writes it to its data directory.
   From then on it refuses that address without reading Ethereum again, across restarts. It has no command that
   clears an incident: the logs that caused it never go away, so resolving it is a decision on Solana (pause the
   route), not in the attester.
4. **Any one attester can stop a claim; none can make one alone.** The client asks every attester about the same
   block: the lowest finalized block among them. It stops if any attester reports an incident, or if two
   configured attesters sign different statements about that block. It counts an attester only when:
   - its key is in the Gateway's `Config`;
   - it serves this program, cluster and chain;
   - its signature verifies over the statement the client expects.

**What the service keeps.** Two append-only files, each readable by its owner only:
- `signatures.jsonl`: every statement it signed;
- `incidents.jsonl`: every incident.

Its key is a Solana keypair file, readable by its owner only, and the service refuses to start with any other
file. A KMS or HSM key (§9) fits the same `Signer` interface. Provider errors are logged by kind only, because an
RPC URL often carries an API key.

## 14. What the Codex review changed (2026-11-21)

Codex reviewed the Gateway, the attesters and the migration flows at `da6649e`
(GATEWAY-CODEX-AUDIT-2026-11-21.md). Each finding, and its fix:

- **G1, retiring without the claim's prerequisites on chain.** Before a retirement is offered, and again just before
  the wallet signs, the app reads from Solana: the route (its address, collection and source), that it is open and
  not paused, that the route holds its collection, the approved metadata's proof against the metadata set on chain,
  the token's copy limit against what is already at the retirement address, and a threshold of attesters that answer
  and read this source (`src/migration/retire-check.ts`). Any failure refuses with the reason; nothing is sent.
- **G2, a counterfeit passing the public check.** An asset entered into the check passes only if its address is one
  of the successor PDAs `[SEED, "successor", retirement address, copy]` for that retirement's claimed copies, where
  only the Gateway can mint. My collection and route progress count an asset only at the address its own retirement
  address and copy number derive.
- **G3, sealing stranding unclaimed retirements.** The route holds its collection; the creator closes it; claims stay
  open for the claim window; then anyone seals it through the Gateway (§8).
- **G4, the second provider confirming only the header.** Both providers are read for finality, balance and outflows
  (§4, step 2).
- **G5, no re-recording after an attester rotation.** A recorded statement's address is
  `[SEED, "statement", digest, attester_epoch (u32 LE)]`: after a rotation the current set records it again. The
  signed digest does not name the epoch, so a signature by a key that stays in the new set counts again; the
  threshold is always checked against the set configured when recording.

The program's account layouts changed (`Config::claim_window`, `Route::closed_at`, `Route::resumed_at`, the statement
seeds) and the route message is v2, so existing local and test deployments are redeployed rather than upgraded.

## 15. What the Codex re-review changed (2026-11-21)

Codex re-reviewed `a3f2fb9` (GATEWAY-CODEX-REREVIEW-A3F2FB9.md): G2, G4 and G5
held; two findings remained.

- **R1, a timer is not proof of settlement.** Sealing after the window could still strand a retirement registered
  nowhere and unclaimed. Now a migration is registered on Solana before its retirement (`reserve_migration`, §5), a
  claim needs the registration, and `seal_route` needs every registration settled (`settle_migration`, §8).
- **R2, approved metadata the claim cannot take.** `reserve_migration` checks the metadata's UTF-8 byte and proof
  limits on chain; the app checks them (`src/migration/claim-limits.ts`) when metadata is approved, before
  registering and before retiring, counting UTF-8 bytes as the program does.

Account layouts changed again (`Route::pending`, `MigrationLedger::settled`; the ledger is created at registration,
not at the first claim), so local and test deployments are redeployed.

## 16. What the Codex review of 1889b20 changed (2026-11-22)

Codex reviewed `1889b20` (GATEWAY-CODEX-REVIEW-1889B20.md): R2 and the
already-arrived case of R1 held; two findings remained.

- **S1, a historical zero is not the cancellation of a signed transfer.** The user chose a source-chain deadline over
  accepting the risk: retirements go through the retirement router (§3), so one held back past its deadline reverts
  and the token stays with its holder. Codex's reproduction (signed while open, held back past the window, then
  broadcast) now reverts, and settling on the zero statement leaves nobody without a successor.
- **S2, settlement ignored a restarted window.** `settle_migration` now refuses while the route is paused and uses
  `max(closed_at, resumed_at) + claim_window`, as `seal_route` does.

Deployments gain `ethereum.retirementRouter` and `ethereum.retireDeadlineSeconds`; a deployment without them is
refused, and the app retires through a router only when its code is the pinned build.

## 17. What an unfinished Codex run on 45daf32 changed (2026-12-03)

The sessions were stopped before they reported; their leads were checked here
(CODEX-REVIEW-45DAF32.md). Three changed the Gateway or its claims:

- **C1, SOL sent to a successor's address blocked its claim.** Core refuses to create an asset at an address that holds
  any lamports, and anyone can compute a successor's address from the retirement address. `claim_migration` now moves them
  to the claim's payer first: the address is the Gateway's PDA, so only the Gateway can sign for it.
- **C2, limits that held one by one and not together.** `reserve_migration` also requires the name, URI and proof to be at
  most 600 bytes together (`MAX_CLAIM_METADATA_BYTES`). A one-copy claim carries about 610 bytes of its own in a
  1,232-byte transaction.
- **C3, copies at once.** Each copy runs six instructions, seven when its address held SOL, and a transaction runs at most
  64. The program still takes 1 to 10; the app claims as many as fit the transaction, and at most eight.

No account layout or instruction changed, so a deployed Gateway can be upgraded in place.

## 18. What Grok's review changed (2026-12-03)

Grok reviewed the programs, the Ethereum side and the app (GROK-REVIEW-2026-12-03.md). Nothing in
the Gateway program changed. Two things changed in what an attester signs and records (§4):

- **E1, copies that never existed.** On OpenSea's Shared Storefront `balanceOf(holder, id)` adds the copies not minted yet when
  `holder` has the token's creator role, and the creator can give that role to any address. Given to a retirement address, it made
  the attesters sign the whole unminted edition as retired there, and the Gateway minted it. What a retirement address holds is
  now read with `balanceOfBatch`, which counts minted copies only, by the attesters, the app and the Check page.
- **E2, one provider could record an incident.** An incident is permanent and any attester's stops a claim, so it now needs both of
  the attester's providers to show the transfer out. When they disagree it signs nothing and records nothing.

Every attester must run this code: two of three still running the old one would sign E1's statement.

## 19. What a live migration changed (2026-12-03)

The first Sepolia to devnet migration after §18's fixes stopped at the attesters, for two reasons the local chains cannot
show. Neither could sign anything wrong; both could leave an original retired and its claim waiting.

- **A healthy attester that could not sign.** A public provider had dropped its old logs, and the outflow rule (§4) reads them
  from the source's first block. The health check, which the app asks for before it offers a retirement, read only the latest
  block. It now also has both providers make that whole search for each source, and fails with the reason; an attester does not
  start without it. One block would not do: a public provider is a pool of servers, and some of them still had it.
- **A rate limit read as a range too wide.** The outflow search narrowed its range, so it asked more often, until it gave up. It
  now waits and asks for the same range again, and fails after about 15 seconds of refusals.
- **Signatures nobody waited for** (found by the migration after §20's upgrade). Three attesters signed in 21 to 23 seconds, and the
  app had stopped listening at 20. It now waits 90 seconds for a signature. Asking again was always safe.

## 20. What Grok's audit of the public repository changed (2026-12-03)

Grok audited the public repository at `14fd3f1`: the programs, the router and the Bins client, without the attester service or
the app. It found no way for a stranger to mint a successor without a statement from the current attesters, and two gaps in how
the Gateway uses a statement's time. Both were proven with a test that failed on the old program
(`gateway.gateway.test.ts`, "a statement's time against Solana's clock") and fixed:

- **M-1, a recorded statement outlived the Ethereum balance.** Nothing expired it. If a privileged party moved a retired original
  out of its retirement address, the attesters signed nothing more, but what they had signed could be claimed at any time later.
  Replacing the attester set did not end it either: the signed digest names no epoch, so keys that stay in the set count again
  when the statement is recorded again. Now a claim needs a block at most six hours old by Solana's clock (§5).
- **M-2, settlement accepted a time that had not come.** A signature about a future block could settle a migration inside its
  claim window, if enough attesters signed one. They never do, and now the program does not depend on it (§4, §8).
- **The mainnet threshold is at least two** (§9). It was a choice at deployment; now the program refuses less.
- **Accepted: L-1,** anyone can delay sealing at their own cost (§8).
- **Corrected:** §12 still said the creator's wallet is the collection's update authority. The route PDA is, as §8 says and the
  program requires.

Both limits are constants. No account layout or instruction changed, so a deployed Gateway can be upgraded in place. Devnet's
was, the same day, and a migration went through it. The attesters need no change. The app refuses a statement too close to its limit before the wallet is asked (`statementTimeProblem` in
`src/migration/flow.ts`).

## 21. The admin's pause and the attesters (2026-12-04)

A preliminary review by ChatGPT of the public repository at `e45bbc8` confirmed no bug. It asked who controls the admin, and how a
compromised key is handled. Checking that found that §9 and the mainnet release disagreed:

- **The pause would have taken a day.** §9 relied on it working at once. The release script made the admin a second vault of the upgrade
  multisig, under the same 24-hour time lock.
- **Without the time lock, the admin was as strong as every attester together.** `set_attesters` replaced them in one transaction.

So what makes a false statement easier to sign now waits inside the program, and the admin has its own multisig with no time lock (§9).
New: `propose_attesters`, `cancel_attester_change`, `apply_attesters` and the `AttesterChange` account. `set_attesters` refuses what it
used to allow. No existing account changed, so a deployed Gateway can be upgraded in place.

§9 also said a fabricated migration was bounded by the per-token copy limit. That limit holds for each retirement address, not for the
token. The text is corrected, with why the program stays as it is.

## 22. The attester against a stranger's requests (2026-12-04)

Found by our own read of the service before the next audit. No signature could be forged with either; both stop claims.

- **One malformed request ended an attester.** The service read the request's target with `new URL` outside its error handling. `GET //`
  is not an address, so the promise was rejected with nobody to handle it, and Node ends the process on that. Anyone who could reach
  enough attesters could keep every claim waiting. The target is now read safely (404), and nothing a request does can end the process.
- **Sixteen unfinished requests kept it busy.** A request counted towards `maxInFlight` from its first byte, and Node gives a client five
  minutes to finish one. Now only a request that has arrived counts, and a client has ten seconds to send it. Waiting for the health
  check's look at the providers takes no place either.

Each was reproduced on the code before, the first on the published `5d5fc7c`, and both against the Docker image after. Tests:
`src/test/attester-service.test.ts`. A flood of well-formed requests is for the proxy in front to limit (the service's README).

## 23. What Grok's audit of `7deeb9a` changed (2026-12-04)

Grok audited the public repository again: the program, the router, the attester service and the client, and ran all its tests. It
confirmed M-1, M-2 and the attesters' wait, and found no way to mint a successor without a balance the current attesters signed, or
the same copy twice. No program changed. Its four findings, two Medium and two Low:

- **The client could be used without its checks** (1 and 2, Medium). `retireTransaction` encoded a retirement with no check of its
  deadline against the claim window, and none that a Shared Storefront transfer mints nothing. The app made both before every
  retirement, in a file that is not public, so it never offered one that failed them. Anyone else using the client could have
  left them out. Now `prepareRetirement` is the way to get a retirement to sign, and the app uses it too (§3).
- **A search for outflows that found nothing because there was nothing to search** (3, Low). With `fromBlock` after the finalized
  head the attester passed every check and signed, with the outflow rule off. It is refused at the start, in the health check and
  for each statement. Grok asked for the contract's creation block; §24 adopts it.
- **Two URLs of one provider were reported, and accepted** (4, Low). The service compared whole host names and only said so in its
  health answer. It does not start now, and clients do not count an attester that says so (§4).
- **Corrected:** §3 said a token sent by hand "still counts". It says now when that is false, and not to do it.
- **Unchanged:** the program sets no longest claim window. The one who deploys chooses it, and the release script sets seven days. A
  window too large to add to a time fails the settlement and never lets one through early.

Tests: `retire-check.gateway.test.ts` (a whole migration through `prepareRetirement`, and every refusal), `attester-service.test.ts`,
`attester-corroboration.test.ts` and `attester-api.test.ts`.

## 24. What Grok's audit of `b7f35cf` changed (2026-12-05)

Grok checked the fixes of §23 and ran every test. It confirmed both Medium findings closed for a caller who uses
`prepareRetirement` and then `retirementStillSafe`, the order of the clock reads and the route check, and the Storefront
mint check. No program changed. Four Low findings, all fixed:

- **A margin before settlement** (1). The client required a retirement's deadline to fall one second before the earliest
  settlement, and a deployment's span one second short of the window. A route read from an RPC node a slot behind the time,
  or a clock's step, could close that second. It must now fall a tenth of the claim window before (most of a day on the
  release's week; a second on the test bed's ten), and a deployment that leaves less is refused, also when settling (§3).
- **The search must reach back to the contract's creation** (3). `fromBlock` was "a block final before the first route opened",
  and the service accepted any block up to the finalized head. Grok showed why that is not enough: a collection key known before
  its route makes the retirement address known too, and a shared proxy's move out of it before `fromBlock` was never seen. The
  service now asks both providers for the contract's code at the block before `fromBlock` and does not start if it was there
  (§4, step 6). The Storefront's is block 11374506, checked on mainnet: no code at 11374505.
- **More ways to write one provider** (4). `localhost.`, `[::ffff:127.0.0.1]` and `0.0.0.0` each passed as a second provider for
  `127.0.0.1`, and `alchemyapi.io` for `alchemy.com`. They are one now; one node on this machine is allowed only for the local
  chain, 31337, not any URL whose chain says 31337 (§4, step 2).
- **The check before signing did not look at what is signed** (4b). `retirementStillSafe` took a retirement and a deadline, and the
  bytes to sign were a separate value: bytes with a later deadline, or for another recipient or token, could pass. It now takes
  the prepared transaction and refuses unless it is that retirement's own encoding, and the encoder is no longer exported (§3).
- **Kept:** a search that starts at the finalized head is still allowed when the contract was created there. With the creation
  check, an earlier contract cannot start there.

Tests: `retirement-deadline.test.ts` (the margin), `retirement-bytes.test.ts` (bytes told apart), `attester-service.test.ts` (the
creation check and Grok's host pairs) and `retire-check.gateway.test.ts` (the margin and other bytes, on the two chains).

## 25. What Grok's audit of `3a15c10` changed (2026-12-07)

Grok checked the fixes of §24 and ran every test (72 unit, 77 end-to-end). It found finding 4b closed for a caller who passes
the prepared transaction, and finding 1 closed on the release's window, and five Low points. No program changed.

- **The route read from a slot behind the clock's** (1). The clock came from a confirmed slot, and the route from whatever
  commitment the caller's connection had: web3.js defaults to finalized, some seconds behind. A route closed in between could
  look open, and a retirement be offered that lands after a settlement is allowed. On a seven-day window the tenth's margin
  covers that; on a test chain's, one second does not. The route is now read at confirmed, and refused unless the RPC node
  answered it as of the clock's slot or later (asked again for a few seconds, then nothing is offered). The app's own
  connection was already confirmed, and the collection's state, read at confirmed, refused a closed route on the test bed even
  before: the slot comparison is what is new. **Not adopted:** a fixed floor under the margin. With the slot compared, the
  margin covers only a clock's step, and a floor of a slot, a block and the commitment gap would leave the test windows (ten
  and thirty seconds) no span at all.
- **Bytes the check never saw** (2). The library never signs; a caller who builds bytes from `routerData` and
  `retirementAddressFor` instead of `prepareRetirement` passes neither check, and those stay exported for tests. §3 now says so
  rather than that nothing else encodes a retirement. In the app, the Gate sends exactly the transaction it checked, frozen,
  and its guarded EVM signer hands the wallet a frozen copy of the five fields the approval's hash covers, taken before the hash:
  an EIP-7702 authorization list, gas or a fee riding along is dropped, and a change to the caller's object after the check
  changes nothing sent.
- **"No code" proves little** (3). The creation check took a provider's "0x" at the block before `fromBlock` as "not there
  yet". A provider that answers "0x" for old state it does not keep passed it. The service now also requires code at `fromBlock`
  itself, so `fromBlock` is the creation block exactly, or 0. The check found a wrong start in the testnet setup: the test
  ERC-1155 was created a block after the ERC-721, and both searches started at the ERC-721's block. Each now starts at its own.
  **Not adopted:** a search from genesis for a contract that was cleared and created again at its address. A cleared contract's
  storage goes with it, so the balance a statement reads holds nothing of the earlier one's moves; since Dencun a contract can
  be cleared only in the transaction that created it.
- **Names for this machine** (4). `localtest.me` and `lvh.me` resolve to `127.0.0.1`, and Debian's `ip6-localhost` to `::1`,
  but counted as providers of their own. The service now looks names up, at the start and at every look at what the providers
  can do: a name any of whose addresses is this machine is this machine, so a pair with one stops the service, or its signing,
  on any chain but 31337. `ip6-localhost`, `ip6-loopback` and `localhost.localdomain` are known by name. **Not adopted:** two
  names that share an address counted as one provider. Companies behind one CDN share addresses.
- **`127.` in a name** (5). `/^127\./` matched names too: `127.com` was this machine. It matches addresses only now, and a
  name like `127.0.0.1.nip.io` is looked up.

Tests: `attester-service.test.ts` (names looked up, the creation block exactly, a name that comes to resolve here),
`retire-check.gateway.test.ts` (a route answered from an older slot, and one read through a connection left at finalized right
after it closed), and the app's `migration-flow.test.ts` (the wallet gets only the hashed fields).

## 26. What Grok's re-check of `40b1226` changed (2026-12-08)

Grok checked the fixes of §25 and ran every test (74 unit, 77 end-to-end). It found the route read at the clock's slot closed,
with no fixed floor needed under the margin; the reasoning about contracts cleared and created again sound, and the creation
check closing the pruned-node hole; and `isThisMachineAddress` right for every way of writing loopback. One Low point. No program
changed.

- **This machine's other addresses** (Low). One node listening on all its addresses passed as two providers on any chain:
  `127.0.0.1` beside the machine's LAN or public address, or the LAN address beside the public one, or a name for either. Only
  loopback and `0.0.0.0` were this machine. Now every address on the machine's network interfaces is too, looked at again at
  every look, so such a pair stops the service, or its signing, on any chain but 31337.
- **A name that changes between the look and the call** (same point). The look and the HTTP client each looked a name up, so a
  name could answer an address elsewhere at the look and this machine's at the call. Each provider's reads now go through its own
  `fetch` (`providerFetch`), which checks the address the connection reached before anything is sent and again before an answer
  is taken: it must be on this machine exactly when the provider was at the start, for as long as the service runs. A look that
  finds a name has moved to or from this machine says so, and nothing is signed until the service is restarted. **Not adopted:**
  pinning each provider to the addresses the look found. Providers behind a CDN change addresses, and the rule decides only
  whether an address is this machine, so the class is what is held.
- **Signing while the look says it cannot** (found while fixing it). A look that found a problem stopped health, which the app asks
  first, but a statement asked for directly was still made. It waits on the same look now: what health says cannot be signed is not
  signed.
- **Left to the operator,** as before: two companies on one CDN address, one remote node behind two unrelated names, and this
  machine's node reached through address translation, which no interface of its own shows: a cloud's 1:1 NAT public address, or a
  container's own address.

Tests: `attester-service.test.ts` (this machine's LAN, IPv6 and public addresses however written, a name for one of them; a
statement refused while health is; a name that moves to this machine between looks; a connection that ends on the wrong side is
refused before anything is sent).

## 27. What Grok's re-check of `214be56` changed (2026-12-09)

Grok checked §26 and ran every test (76 unit, 77 end-to-end). It found no path by which a provider's read comes over a connection
of the wrong side: a refused connection got no bytes, on a fresh socket, a kept-alive one or TLS, and redirects are not followed.
It found two Low points in `providerFetch` as an HTTP client, both open only to a configured provider, or to whoever answers for
its name. No program changed.

- **An answer that ends the process** (Low). The fetch built its `Response` inside a listener: a status outside 200 to 599 made
  that throw where nothing caught it, and Node ends the process on that; a 101 came as an upgrade, not an answer, and the fetch
  never settled, not even when viem's timeout aborted it. Now the fetch settles exactly once whatever it is sent: a status outside
  200 to 599 or an upgrade is refused, as is a connection closed or aborted before the answer's end; a header value a `Headers`
  cannot carry is left out (Node's own parser refused the NUL Grok named, on this machine); and anything else that throws refuses
  that one request.
- **An answer held whole** (Low). Every byte was kept and only then given to viem, whose 10 MiB limit came too late. The fetch now
  refuses an answer whose length says it is over 10 MiB before reading it, and one that grows past it as soon as it does.
- **Left as §26 says:** this machine's node reached through address translation; the class held, not the addresses, so a provider
  that started elsewhere may be reached at any other address that is not this machine's; and a look that stands five minutes, in
  which a statement already past it is held only by the connection check.
- **The fixture script** wrote mainnet's Squads treasury balance over a committed file on every run. It copies the Squads
  accounts only when missing, or with `--update`, now.

Tests: `attester-service.test.ts` (statuses 101, 199 and 600, an answer cut off, one too large by its length and one that grows,
an answer that stops and is aborted, and kept-alive connections still read).

## 28. What Grok's re-check of `8f09561` changed (2026-12-10)

Grok checked §27 and ran every test (77 unit, 77 end-to-end) on Node 22 and 23. It found that a finished answer settles once, on
a fresh connection, a kept-alive one, `Connection: close`, HTTP/1.0 and TLS: the close events come after the answer's end has
settled it. Every bad answer it tried was refused once, with nothing thrown outside the fetch; a length over 10 MiB was refused
before any byte was read, a chunked answer at its eleventh MiB, and one of exactly 10 MiB was read. The documented test run now
leaves the working tree unchanged. One Low point. No program changed.

- **Pieces held as objects** (Low). The 10 MiB limit counted bytes, but each piece the provider sent was kept as its own buffer,
  some 200 bytes of objects each, so an answer sent one byte at a time held about 2 GB of memory before reaching the limit, within
  the 15-second timeout. Measured here before the change: 100,000 one-byte pieces held 20 MiB, 400,000 held 81 MiB. Each piece
  is now copied into one buffer and let go; the buffer starts at the length the answer gives, or 64 KiB, and doubles up to the
  limit (since §29 it grows only with the bytes that came). After the change 2,000,000 one-byte pieces held 0.3 MiB of objects and the 2 MiB of bytes.
- **Noted, not changed.** A good answer is copied once more when it is handed to viem, so it peaks at about twice its size. The
  limit is per answer: 16 statements at once, each reading both providers, and the look's searches can each hold up to 10 MiB,
  some hundreds of MiB at worst, and only from a configured provider. **Not adopted:** one budget shared by all answers. A provider
  that filled it would stop the other provider's reads, which stops signing as surely as running out of memory does.

Tests: `attester-service.test.ts` (an answer sent a byte at a time read through viem, one past several doublings byte for byte,
exactly the limit allowed and a byte more refused). The memory figures are from a script that runs the provider in another
process; a unit test cannot measure memory reliably.

## 29. What Grok's re-check of `f8ed9e8` changed (2026-12-11)

Grok checked §28 and ran every test (78 unit, 77 end-to-end) on Node 23. No defect: answers chunked, with a length and in
HTTP/1.0 came back byte for byte at every size it tried up to exactly 10 MiB, a byte more was refused, bytes past a given length
were never part of the answer, and 1,000,000 one-byte pieces held about 2 MiB. §26–§27 still hold. No program changed.

- **Held ahead of the bytes** (from its measurements). The buffer was sized by the length an answer gives, so an answer that
  gave 10 MiB and sent one byte held 10 MiB until it ended or timed out. Measured here: 16 such answers held 160 MiB of buffers.
  The buffer now grows only with the bytes that came: it starts at 64 KiB, or at the length given if that is smaller, doubles
  up to the limit, and never past the length given. The same 16 answers now hold 1 MiB.
- **Noted, not changed.** While the buffer doubles, the old and the new one both exist for the copy.

Tests: `attester-service.test.ts` (answers with a length of 0, 1, 65,535–65,537, 300,000 and exactly the limit, and HTTP/1.0 to
the close, byte for byte in pieces of many sizes; a length the bytes do not reach refused; bytes past the length never read; an
answer that gives the limit and sends one byte never asks for more than 64 KiB, which fails on `f8ed9e8`).

## 30. What Grok's re-check of `1aad0db` changed (2026-12-11)

Grok checked §29 and ran every test (80 unit, 77 end-to-end) on Node 23. No defect: at every length it tried, given or not, the
buffer started at 64 KiB or less, doubled, stopped at the length given, and an answer was read byte for byte; Node refuses a length
that is not a whole number before the fetch sees it. §26–§28 still hold. No program changed, and no code either.

- **Noted, not changed.** With no length the buffer can be up to twice the bytes that came, never past the limit: 4 MiB and one
  byte keep 8 MiB, 8 MiB and one byte keep 10 MiB. A provider must send the bytes to make the attester hold them; growing by less
  than double would mean more copies of every large answer.

Tests: `attester-service.test.ts` now asserts the largest buffer at each step Grok measured: with no length (1 byte to 10 MiB,
each side of every doubling), a whole answer of a given length (0 to 10 MiB, exactly that length), and one that gives a length and
stops short (64 KiB at most until more came, never past the length given).
