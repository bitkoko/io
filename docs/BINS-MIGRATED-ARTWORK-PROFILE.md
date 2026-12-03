# Bins: the migrated-artwork profile (amendment A4)

Status: **built** as Bins amendment A4, 2026-11-27 (step 5be), option A. One deviation: no external plugin is
accepted on the piece either, AppData included, which §3 below allows. Tested in LiteSVM
(`programs/bitkoko_bins/tests/sealed_collection.rs`) and on a local validator through the app. Not reviewed or
audited; not deployed to devnet. The draft as reviewed on 2026-11-17 follows.

**The problem.** Today `read_supported_asset` (`programs/bitkoko_bins/src/core_asset.rs`) accepts only a bare
Core asset: no plugins, no external plugins, no collection. It checks that at activation, close, redemption and
return. A Gateway successor ([GATEWAY-SPEC.md](GATEWAY-SPEC.md) §5) is in a collection and has plugins, so it
cannot be vaulted. Stripping its provenance to fit is not an option.

**The requirement.** Once vaulted, nobody may be able to:
- stop the artwork's transfer at redemption or return;
- move or freeze it;
- change what it is.

Today D7 achieves this by removing the asset's update authority at activation. A collection member cannot have
that done without leaving its collection, so the profile has to achieve the same some other way.

## 1. Facts this rests on (Metaplex Core, `mpl-core` 0.12.1, the crate Bins builds against)

- **The plugin types:**
  - **19 built-in:** Royalties, FreezeDelegate, BurnDelegate, TransferDelegate, UpdateDelegate,
    PermanentFreezeDelegate, Attributes, PermanentTransferDelegate, PermanentBurnDelegate, Edition,
    MasterEdition, AddBlocker, ImmutableMetadata, VerifiedCreators, Autograph, BubblegumV2, FreezeExecute,
    PermanentFreezeExecute, Groups.
  - **7 external:** LifecycleHook, Oracle, AppData, LinkedLifecycleHook, LinkedAppData, DataSection,
    AgentIdentity.
- **Collection plugins apply to the collection's assets.** Royalties on a collection is referenced by all its
  assets ([Core plugins](https://metaplex.com/docs/smart-contracts/core/plugins)).
- **Permanent plugins can only be added at creation.** That covers the permanent freeze, transfer, burn and
  freeze-execute plugins, on assets and collections.
- **The update authority can add and update authority-managed plugins at any time.**
- **AddBlocker is only partial protection.** It stops new authority-managed plugins
  ([AddBlocker](https://metaplex.com/docs/smart-contracts/core/plugins/addBlocker)). Its documentation does not
  say it stops external plugin adapters, and a LifecycleHook or Oracle can reject a transfer. Bins must not
  rely on AddBlocker alone.
- **A Royalties rule set (allow or deny list) can block a transfer** by the vault program. Only `RuleSet::None`
  imposes nothing.
- **A plugin whose authority is `Address(x)` stays changeable by x,** whatever the asset's update authority is.
- **A collection's update authority is a plain address** (`BaseCollectionV1.update_authority: Pubkey`); there is
  no "none". An asset can leave its collection: its update authority goes from `Collection` to `Address`, and
  then optionally to `None`.

**Consequence:** whoever controls a vaulted asset's collection, or holds an `Address` authority on any of its
plugins, could block redemption. The profile must leave nobody in either position.

**Tested on the real Core program (2026-11-17,** `protocol/gateway/test-bed/route-collection.gateway.test.ts`):
AddBlocker does not stop a collection's update authority attaching an Oracle to the collection or its assets, and
with one attached a holder cannot move their own piece. So a collection held by anyone can always be frozen by
them.

## 2. Two options

### Option A (recommended): stay in the collection, controlled by nobody new

The asset keeps its collection membership, so a redeemed artwork is still a recognised member of its migrated
collection. The collection's update authority must be **the sealed authority**
`6aGDizjvzL3tU286NaHCpBxfoDUzTgmB4mt8mRycRFdr` ([GATEWAY-SPEC.md](GATEWAY-SPEC.md) §8), with no Update Delegate
left: nobody can act on the collection.

A collection held by a Gateway PDA (the earlier case 2) is withdrawn. Route collections are held by the creator's
wallet until sealed (GATEWAY-SPEC §8), and the test above shows any holder can freeze the pieces.

**For AZAT:** migrate all ten, seal the route, then vault.

### Option B (withdrawn): leave the collection when vaulted

Withdrawn 2026-11-17. Successors are locked at mint (GATEWAY-SPEC §5), and the real Core program refuses to move a
locked successor out of its collection. A redeemed artwork therefore stays a member of its collection.

**Decision: option A, sealed collections only.**

## 3. The profile, under option A (checked at activation)

**The asset:**
- **Owner and update authority:** owned by the depositor, as today; update authority `Collection(C)`.
- **Built-in plugins allowed,** each with authority `UpdateAuthority` or `None`:
  - Attributes;
  - ImmutableMetadata (**required**, so the name and URI are fixed, as D7 fixes them today);
  - VerifiedCreators;
  - Edition;
  - AddBlocker;
  - Royalties, only with `RuleSet::None`.
- **External plugins allowed:** AppData only, with plugin authority and data authority each `UpdateAuthority`
  or `None`.
- **Everything else is refused:**
  - FreezeDelegate, TransferDelegate, BurnDelegate, UpdateDelegate;
  - every permanent plugin;
  - Autograph, FreezeExecute, BubblegumV2, Groups;
  - LifecycleHook, Oracle, LinkedLifecycleHook, LinkedAppData, DataSection, AgentIdentity;
  - any plugin whose authority is `Owner` or `Address`.
- **Not frozen.**
- **After a marketplace sale.** Listing on a Core marketplace adds an owner-managed Freeze Delegate and Transfer
  Delegate. A sale or transfer returns their authority to the owner, but the plugins stay on the asset (proven in
  `protocol/gateway/test-bed/marketplace.gateway.test.ts`). So the profile stays strict, and the app prepares the
  asset instead: `prepareForBinIntake` (`src/migration/marketplace-readiness.ts`) lists the expired delegates, and
  the retire transaction removes them first, signed by the owner. A live listing (frozen, or a delegate held by
  anyone else) is refused with "Cancel the listing first".

**The collection C:**
- **Owner and authority:** owned by Core; its update authority is the sealed authority, and it has no Update
  Delegate (§2).
- **Built-in plugins allowed,** with authority `UpdateAuthority` or `None`:
  - Attributes;
  - VerifiedCreators;
  - MasterEdition;
  - AddBlocker;
  - Royalties, only with `RuleSet::None`.
- **External plugins allowed:** none.
- **Everything else is refused,** in particular:
  - every permanent plugin;
  - UpdateDelegate;
  - LinkedLifecycleHook and LinkedAppData;
  - Oracle and LifecycleHook;
  - Groups and BubblegumV2.

**No allowlist is needed,** since only sealed collections qualify.

**At close, redemption and return,** the same check runs again, as today. The asset cannot be repaired at that
point, so this is defence in depth. Prevention is the profile at activation.

**Redemption and return:** the vault's transfer passes the collection account, as Core requires for a member.
`RuleSet::None` puts no condition on the vault program.

## 4. The bare profile stays

Bins keeps accepting today's bare asset (no plugins, no collection, D7 at activation) unchanged. The migrated
profile is a second accepted shape, chosen at activation by what the asset is.

## 5. How Bins would read it

- **Parse, don't count bytes.** Today's check treats "any bytes after the base asset" as "has plugins". The new
  check parses the plugin header (`PluginHeaderV1`) and registry (`PluginRegistryV1`: records with type and
  authority, and external records with type, authority and lifecycle checks), for the asset and the collection.
  It reads only what the rules above need: the Royalties rule set, the AppData data authority.
- **Measure the cost.** The compute cost is measured in LiteSVM before the amendment is accepted.

## 6. Tests the amendment must pass

1. **Everything refused is refused.** A LiteSVM case for each refused plugin, on the asset and on the collection,
   and for each `Owner` or `Address` authority.
2. **Rule sets:** Royalties with an allow list, refused; with a deny list, refused; `RuleSet::None`, accepted.
3. **Collection authority:** a sealed collection is accepted. A collection held by a wallet or by any program (a
   Gateway PDA included) is refused, and so is a sealed one that kept an Update Delegate or carries an external
   plugin adapter.
4. **ImmutableMetadata** missing on the asset is refused.
5. **A full run:** a Gateway successor (M2) is activated, redeemed and returned, with the collection account
   passed, and is still a member of its collection afterwards.
6. **The bare profile:** all of today's tests still pass unchanged.
7. **A successor that was sold on a marketplace:** with its expired delegates removed in the retire transaction,
   it is accepted; with them left in place, it is refused; while listed, the retire transaction fails.

## 7. Questions for the review

1. **Option A case 2:** resolved 2026-11-17: sealed only (GATEWAY-SPEC §8).
2. **The allowed lists:** should AppData be allowed at all, if the provenance lives in Attributes?
3. **VerifiedCreators and Edition:** are they safe to allow, or should v1 refuse anything not strictly needed?
