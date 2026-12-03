//! Trident fuzz test for the Bitkoko Bins program, run against the program's own `.so` and the
//! real Metaplex Core and Token Metadata binaries (Trident.toml).
//!
//! Each iteration starts from an empty chain: a Bin with a random cost, four users and twenty junk
//! sources (Core assets, NFTs, pNFTs and SPL tokens). Flows then pick random actors, sources,
//! rewards, amounts, deadlines and times, often wrong on purpose, and one intake flow in two also
//! swaps one account of the instruction for another address. For every transaction the harness
//! predicts from its own model whether the program must accept it; any disagreement is a finding.
//! A rejected transaction must leave every watched account unchanged, and after every flow the
//! spec §5 identities and the §6 history chain are checked against the chain.
//!
//! Trident does not verify signatures: an account marked as signer is treated as signed. The
//! harness only marks accounts a real user could sign for (users, the admin, new keypairs).

use std::collections::HashMap;

use anchor_lang::{system_program, AccountDeserialize, AnchorSerialize, InstructionData, ToAccountMetas};
use anchor_spl::associated_token::{get_associated_token_address, spl_associated_token_account};
use anchor_spl::token::{spl_token, Mint, TokenAccount};
use bitkoko_bins::state::{Bin, BinStatus, Campaign, CampaignStatus, RetirementReceipt};
use bitkoko_bins::{accounts, instruction, HISTORY_DOMAIN, SEED_PREFIX};
use mpl_token_metadata::accounts::{MasterEdition, Metadata, TokenRecord};
use mpl_token_metadata::instructions::{CreateV1Builder as TmCreateV1, MintV1Builder as TmMintV1};
use mpl_token_metadata::types::{PrintSupply, TokenStandard};
use solana_sha256_hasher::hashv;
use trident_fuzz::fuzzing::*;

const USERS: usize = 4;
const MINT_LEN: usize = 82;
/// The program's upgrade authority in Trident.toml: only it can run `init_config`.
const UPGRADER: Pubkey = Pubkey::new_from_array([7; 32]);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Core,
    Nft,
    Pnft,
    Tokens,
}

#[derive(Clone, Debug)]
struct Source {
    kind: Kind,
    /// The Core asset, or the mint.
    key: Pubkey,
    owner: Pubkey,
    /// The owner's token account (NFT, pNFT, tokens).
    token: Pubkey,
    /// Raw units the owner holds (tokens; 1 for an unretired NFT).
    held: u64,
    supply: u64,
    retired: bool,
}

#[derive(Clone, Debug)]
struct PermitModel {
    source: Pubkey,
    owner: Pubkey,
    reward: u64,
    deadline: i64,
    /// Token permits only.
    amount: u64,
    used: bool,
    revoked: bool,
    revision: u32,
    /// A `TokenPermit` (§4.8) rather than a `Permit` (§4.3).
    token: bool,
}

impl PermitModel {
    /// Its revision chain: the source for a `Permit`, the mint and owner for a `TokenPermit`.
    fn chain(&self) -> (Pubkey, Pubkey) {
        (self.source, if self.token { self.owner } else { Pubkey::default() })
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
enum Status {
    #[default]
    Active,
    Redeemed,
    Returned,
}

/// The model of one iteration. `Default` because Trident resets it between iterations.
#[derive(Default)]
struct World {
    admin: Pubkey,
    /// The Bin's recovery recipient, fixed at activation (§4.9): the admin or another key.
    recovery: Pubkey,
    users: Vec<Pubkey>,
    bin_asset: Pubkey,
    mint: Pubkey,
    config: Pubkey,
    bin: Pubkey,
    campaign: Pubkey,
    reserve: Pubkey,
    budget: u64,
    close_after: i64,
    sources: Vec<Source>,
    permits: HashMap<Pubkey, PermitModel>,
    /// The latest revision of each permit chain (`PermitModel::chain`).
    latest: HashMap<(Pubkey, Pubkey), u32>,
    paused: bool,
    closed: bool,
    status: Status,
    paid: u64,
    cost: u64,
    burned_at_close: u64,
    redeemed: u64,
    holder_burned: u64,
    recipient: Pubkey,
    receipts: Vec<Pubkey>,
    /// Addresses other than the users that were sent reward tokens.
    other_holders: Vec<Pubkey>,
}

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &bitkoko_bins::ID).0
}

/// Revision `revision` of a `Permit` (`owner` = None) or of `owner`'s `TokenPermit` for `source`.
fn permit_address(campaign: &Pubkey, source: &Pubkey, owner: Option<&Pubkey>, revision: u32) -> Pubkey {
    let revision = revision.to_le_bytes();
    match owner {
        None => pda(&[SEED_PREFIX, b"permit", campaign.as_ref(), source.as_ref(), &revision]),
        Some(owner) => pda(&[SEED_PREFIX, b"token-permit", campaign.as_ref(), source.as_ref(), owner.as_ref(), &revision]),
    }
}

fn bins_ix(accounts: impl ToAccountMetas, data: impl InstructionData) -> Instruction {
    Instruction { program_id: bitkoko_bins::ID, accounts: accounts.to_account_metas(None), data: data.data() }
}

#[derive(FuzzTestMethods)]
struct FuzzTest {
    trident: Trident,
    fuzz_accounts: World,
}

#[flow_executor]
impl FuzzTest {
    fn new() -> Self {
        Self { trident: Trident::default(), fuzz_accounts: World::default() }
    }

    // ---------------------------------------------------------------------------------------
    // Setup: a fresh Bin, users and junk every iteration
    // ---------------------------------------------------------------------------------------

    #[init]
    fn start(&mut self) {
        let admin = self.trident.random_pubkey();
        self.trident.airdrop(&admin, 1_000 * LAMPORTS_PER_SOL);
        let users: Vec<Pubkey> = (0..USERS)
            .map(|_| {
                let u = self.trident.random_pubkey();
                self.trident.airdrop(&u, 100 * LAMPORTS_PER_SOL);
                u
            })
            .collect();

        let bin_asset = self.core_asset(&admin, &admin);
        let bin = pda(&[SEED_PREFIX, b"bin", bin_asset.as_ref()]);
        let campaign = pda(&[SEED_PREFIX, b"campaign", bin.as_ref()]);
        let config = pda(&[SEED_PREFIX, b"config"]);
        let budget = self.trident.random_from_range(1..=300u64);

        // Spec §3 setup: reward mint, reserve holding C, no mint authority.
        let mint = self.trident.random_pubkey();
        let reserve = get_associated_token_address(&campaign, &mint);
        let rent = 1_461_600; // rent-exempt minimum for an 82-byte mint
        let setup = [
            solana_sdk::system_instruction::create_account(&admin, &mint, rent, MINT_LEN as u64, &spl_token::ID),
            spl_token::instruction::initialize_mint2(&spl_token::ID, &mint, &admin, None, 0).unwrap(),
            spl_associated_token_account::instruction::create_associated_token_account(&admin, &campaign, &mint, &spl_token::ID),
            spl_token::instruction::mint_to(&spl_token::ID, &mint, &reserve, &admin, &[], budget).unwrap(),
            spl_token::instruction::set_authority(&spl_token::ID, &mint, None, spl_token::instruction::AuthorityType::MintTokens, &admin, &[])
                .unwrap(),
        ];
        self.must(&setup, "setup: reward mint");

        // §2: only the upgrade authority initializes; it names the admin.
        let program_data = self.trident.get_program_data_address_v3(&bitkoko_bins::ID);
        let init_by = |authority: Pubkey| {
            bins_ix(
                accounts::InitConfig {
                    authority,
                    config,
                    reward_mint: mint,
                    program: bitkoko_bins::ID,
                    program_data,
                    system_program: system_program::ID,
                },
                instruction::InitConfig { admin },
            )
        };
        let first_caller = self.trident.random_pubkey();
        self.trident.airdrop(&first_caller, LAMPORTS_PER_SOL);
        for (caller, label) in [(admin, "init_config by the admin"), (first_caller, "init_config by a first caller")] {
            if self.trident.process_transaction(&[init_by(caller)], Some(label)).is_success() {
                eprintln!("FINDING (verdict) {label}: accepted, but only the upgrade authority may initialize");
                panic!("{label}: accepted");
            }
        }
        self.trident.airdrop(&UPGRADER, LAMPORTS_PER_SOL);
        // D8: the upgrade authority may not name itself as the admin.
        let mut itself = init_by(UPGRADER);
        itself.data = anchor_lang::InstructionData::data(&instruction::InitConfig { admin: UPGRADER });
        if self.trident.process_transaction(&[itself], Some("init_config naming the upgrader")).is_success() {
            eprintln!("FINDING (verdict) init_config naming the upgrader: accepted, but the admin must be another key");
            panic!("init_config naming the upgrader: accepted");
        }
        self.must(&[init_by(UPGRADER)], "init_config");
        let now = self.trident.get_current_timestamp();
        let close_after = now + self.trident.random_from_range(86_400..=5 * 86_400i64);
        let activate = |recovery: Pubkey| {
            bins_ix(
                accounts::ActivateBin {
                    admin,
                    config,
                    asset: bin_asset,
                    bin,
                    campaign,
                    reward_mint: mint,
                    reserve,
                    mpl_core_program: mpl_core::ID,
                    system_program: system_program::ID,
                    bin_collection: None,
                },
                instruction::ActivateBin { cost: budget, terms_hash: [7; 32], close_after, recovery },
            )
        };
        // §4.9: never one of the deployment's own addresses.
        for own in [bin, campaign, config, reserve, bin_asset, system_program::ID] {
            if self.trident.process_transaction(&[activate(own)], Some("activate_bin, own recovery")).is_success() {
                eprintln!("FINDING (verdict) activate_bin: accepted {own} as the recovery recipient");
                panic!("activate_bin: own address as recovery accepted");
            }
        }
        let recovery = if self.trident.random_from_range(0..2u8) == 0 { admin } else { self.trident.random_pubkey() };
        self.must(&[activate(recovery)], "activate_bin");

        let mut sources = Vec::new();
        for user in &users {
            for kind in [Kind::Core, Kind::Core, Kind::Nft, Kind::Pnft, Kind::Tokens] {
                let source = match kind {
                    Kind::Core => {
                        let key = self.core_asset(&admin, user);
                        Source { kind, key, owner: *user, token: Pubkey::default(), held: 1, supply: 1, retired: false }
                    }
                    Kind::Nft | Kind::Pnft => self.metadata_nft(&admin, user, kind == Kind::Pnft),
                    Kind::Tokens => self.junk_tokens(&admin, user),
                };
                sources.push(source);
            }
        }

        self.fuzz_accounts = World {
            admin,
            recovery,
            users,
            bin_asset,
            mint,
            config,
            bin,
            campaign,
            reserve,
            budget,
            close_after,
            sources,
            cost: budget,
            ..World::default()
        };
        self.check("init");
    }

    // ---------------------------------------------------------------------------------------
    // Flows
    // ---------------------------------------------------------------------------------------

    /// `create_permit` for a Core asset or an NFT mint (§4.3), sometimes by a non-admin, for the
    /// Bin itself, a random address, a zero reward or a past deadline.
    #[flow]
    fn permit(&mut self) {
        let (actor, source) = (self.pick_actor(true), self.pick_permit_source());
        let owner = self.pick_owner_for(&source);
        let reward = self.random_reward();
        let deadline = self.trident.get_current_timestamp() + self.trident.random_from_range(-100..=20_000i64);
        let w = &self.fuzz_accounts;
        let permit = permit_address(&w.campaign, &source, None, 0);
        let now = self.trident.get_current_timestamp();
        let expected = actor == w.admin
            && self.open_for_permits()
            && reward > 0
            && deadline > now
            && source != w.bin_asset
            && !w.latest.contains_key(&(source, Pubkey::default()));
        let ix = bins_ix(
            accounts::CreatePermit {
                admin: actor,
                config: w.config,
                bin: w.bin,
                campaign: w.campaign,
                source_asset: source,
                permit,
                system_program: system_program::ID,
            },
            instruction::CreatePermit { owner, reward, deadline, terms_hash: [9; 32] },
        );
        if self.run(&[ix], "create_permit", expected, &[permit]) {
            let model = PermitModel { source, owner, reward, deadline, amount: 0, used: false, revoked: false, revision: 0, token: false };
            self.fuzz_accounts.latest.insert(model.chain(), 0);
            self.fuzz_accounts.permits.insert(permit, model);
        }
        self.check("create_permit");
    }

    /// `create_token_permit` (§4.8), for token mints and, wrongly, NFT mints, Core assets, the
    /// reward mint and random addresses; random amounts including zero and more than held.
    #[flow]
    fn token_permit(&mut self) {
        let actor = self.pick_actor(true);
        let tokens: Vec<Pubkey> = self.fuzz_accounts.sources.iter().filter(|s| s.kind == Kind::Tokens).map(|s| s.key).collect();
        let source = if self.trident.random_from_range(0..10u8) < 7 {
            tokens[self.trident.random_from_range(0..tokens.len())]
        } else {
            self.pick_permit_source()
        };
        let owner = self.pick_owner_for(&source);
        let held = self.source_by_key(&source).map_or(0, |s| s.held);
        let amount = match self.trident.random_from_range(0..10u8) {
            0 => 0,
            1 => held.saturating_add(self.trident.random_from_range(1..=1_000u64)),
            _ => self.trident.random_from_range(1..=held.max(1)),
        };
        let reward = self.random_reward();
        let deadline = self.trident.get_current_timestamp() + self.trident.random_from_range(-100..=20_000i64);
        let w = &self.fuzz_accounts;
        let permit = permit_address(&w.campaign, &source, Some(&owner), 0);
        let is_token_mint = self.source_by_key(&source).is_some_and(|s| s.kind == Kind::Tokens);
        let now = self.trident.get_current_timestamp();
        let expected = actor == w.admin
            && self.open_for_permits()
            && is_token_mint
            && amount > 0
            && reward > 0
            && deadline > now
            && !w.latest.contains_key(&(source, owner));
        let ix = bins_ix(
            accounts::CreateTokenPermit {
                admin: actor,
                config: w.config,
                bin: w.bin,
                campaign: w.campaign,
                mint: source,
                permit,
                system_program: system_program::ID,
            },
            instruction::CreateTokenPermit { owner, amount, reward, deadline, terms_hash: [9; 32] },
        );
        if self.run(&[ix], "create_token_permit", expected, &[permit]) {
            let model = PermitModel { source, owner, reward, deadline, amount, used: false, revoked: false, revision: 0, token: true };
            self.fuzz_accounts.latest.insert(model.chain(), 0);
            self.fuzz_accounts.permits.insert(permit, model);
        }
        self.check("create_token_permit");
    }

    /// `revoke_permit` or `revoke_token_permit` (§4.3, §4.8) on any permit, used, revoked or
    /// not, by the admin or someone else, at any time.
    #[flow]
    fn revoke(&mut self) {
        let Some((permit, model)) = self.pick_permit() else { return };
        let actor = self.pick_actor(true);
        let w = &self.fuzz_accounts;
        let expected = actor == w.admin && !model.used && !model.revoked;
        let ix = if model.token {
            bins_ix(accounts::RevokeTokenPermit { admin: actor, config: w.config, permit }, instruction::RevokeTokenPermit {})
        } else {
            bins_ix(accounts::RevokePermit { admin: actor, config: w.config, permit }, instruction::RevokePermit {})
        };
        if self.run(&[ix], "revoke", expected, &[permit]) {
            self.fuzz_accounts.permits.get_mut(&permit).unwrap().revoked = true;
        }
        self.check("revoke");
    }

    /// `replace_permit` or `replace_token_permit`: any permit, mostly the latest of its chain,
    /// with new terms that are sometimes invalid.
    #[flow]
    fn replace(&mut self) {
        let Some((old, model)) = self.pick_permit() else { return };
        let actor = self.pick_actor(true);
        let owner = if model.token { model.owner } else { self.pick_owner_for(&model.source) };
        let held = self.source_by_key(&model.source).map_or(0, |s| s.held);
        let amount = match self.trident.random_from_range(0..10u8) {
            0 => 0,
            _ => self.trident.random_from_range(1..=held.max(1)),
        };
        let reward = self.random_reward();
        let deadline = self.trident.get_current_timestamp() + self.trident.random_from_range(-100..=20_000i64);
        let now = self.trident.get_current_timestamp();
        let w = &self.fuzz_accounts;
        let latest = w.latest[&model.chain()] == model.revision;
        let next = permit_address(&w.campaign, &model.source, model.token.then_some(&model.owner), model.revision + 1);
        let expected = actor == w.admin
            && latest
            && !model.used
            && self.open_for_permits()
            && reward > 0
            && deadline > now
            && (!model.token || amount > 0);
        let terms_hash = [10; 32];
        let ix = if model.token {
            bins_ix(
                accounts::ReplaceTokenPermit {
                    admin: actor,
                    config: w.config,
                    bin: w.bin,
                    campaign: w.campaign,
                    mint: model.source,
                    old_permit: old,
                    permit: next,
                    system_program: system_program::ID,
                },
                instruction::ReplaceTokenPermit { amount, reward, deadline, terms_hash },
            )
        } else {
            bins_ix(
                accounts::ReplacePermit {
                    admin: actor,
                    config: w.config,
                    bin: w.bin,
                    campaign: w.campaign,
                    source_asset: model.source,
                    old_permit: old,
                    permit: next,
                    system_program: system_program::ID,
                },
                instruction::ReplacePermit { owner, reward, deadline, terms_hash },
            )
        };
        if self.run(&[ix], "replace", expected, &[old, next]) {
            let w = &mut self.fuzz_accounts;
            w.permits.get_mut(&old).unwrap().revoked = true;
            let new = PermitModel {
                owner,
                reward,
                deadline,
                amount: if model.token { amount } else { 0 },
                used: false,
                revoked: false,
                revision: model.revision + 1,
                ..model
            };
            w.latest.insert(new.chain(), new.revision);
            w.permits.insert(next, new);
        }
        self.check("replace");
    }

    /// An intake with every account as the program expects it.
    #[flow]
    fn intake(&mut self) {
        self.intake_inner(false);
        self.check("intake");
    }

    /// Intake carries the most logic, so it gets more of the flows than the rest.
    #[flow]
    fn intake_again(&mut self) {
        self.intake_inner(false);
        self.check("intake");
    }

    #[flow]
    fn intake_once_more(&mut self) {
        self.intake_inner(false);
        self.check("intake");
    }

    /// An intake with one account swapped for another address: it must always be rejected.
    #[flow]
    fn intake_with_swapped_account(&mut self) {
        self.intake_inner(true);
        self.check("intake (swapped account)");
    }

    /// `set_pause` by the admin or someone else.
    #[flow]
    fn pause(&mut self) {
        let actor = self.pick_actor(true);
        let paused = self.trident.random_from_range(0..8u8) == 0;
        let w = &self.fuzz_accounts;
        let expected = actor == w.admin;
        let ix = bins_ix(accounts::SetPause { admin: actor, config: w.config }, instruction::SetPause { paused });
        if self.run(&[ix], "set_pause", expected, &[]) {
            self.fuzz_accounts.paused = paused;
        }
        self.check("set_pause");
    }

    /// `close_campaign` by the admin or anyone, before or after `close_after` (§4.5).
    #[flow]
    fn close(&mut self) {
        let actor = if self.trident.random_from_range(0..30u8) == 0 { self.fuzz_accounts.admin } else { self.pick_actor(false) };
        // The recovery account must be the Bin's recovery recipient; sometimes it is the caller.
        let recovery = if self.trident.random_from_range(0..6u8) == 0 { actor } else { self.fuzz_accounts.recovery };
        let w = &self.fuzz_accounts;
        let now = self.trident.get_current_timestamp();
        let expected = !w.closed && w.status == Status::Active && (actor == w.admin || now >= w.close_after) && recovery == w.recovery;
        let (reserve_key, mint_key) = (w.reserve, w.mint);
        let reserve_before = self.token_amount(&reserve_key);
        let supply_before = self.mint_supply(&mint_key);
        let w = &self.fuzz_accounts;
        let ix = bins_ix(
            accounts::CloseCampaign {
                caller: actor,
                config: w.config,
                bin: w.bin,
                campaign: w.campaign,
                reward_mint: w.mint,
                reserve: w.reserve,
                bin_asset: w.bin_asset,
                recovery,
                mpl_core_program: mpl_core::ID,
                token_program: spl_token::ID,
                system_program: system_program::ID,
                bin_collection: None,
            },
            instruction::CloseCampaign {},
        );
        if self.run(&[ix], "close_campaign", expected, &[]) {
            let w = &mut self.fuzz_accounts;
            w.closed = true;
            w.burned_at_close = reserve_before;
            let left = supply_before - reserve_before;
            if left > 0 {
                w.cost = left;
            } else {
                w.status = Status::Returned;
            }
        }
        self.check("close_campaign");
    }

    /// `redeem_bin` by a random holder to a random recipient (§4.6).
    #[flow]
    fn redeem(&mut self) {
        let actor = self.pick_actor(false);
        let gather_odds = if self.fuzz_accounts.closed { 8 } else { 3 };
        if self.trident.random_from_range(0..10u8) < gather_odds {
            self.gather_tokens_to(&actor);
        }
        let w = &self.fuzz_accounts;
        let own_addresses = [
            w.bin,
            w.campaign,
            w.config,
            w.reserve,
            w.bin_asset,
            pda(&[SEED_PREFIX, b"redemption", w.bin.as_ref()]),
            mpl_core::accounts::AssetSigner::find_pda(&w.bin_asset).0,
            bitkoko_bins::ID,
            mpl_core::ID,
            spl_token::ID,
            system_program::ID,
        ];
        let (recipient, own) = match self.trident.random_from_range(0..10u8) {
            0 => (own_addresses[self.trident.random_from_range(0..own_addresses.len())], true),
            1..=5 => (self.pick_actor(false), false),
            _ => (self.trident.random_pubkey(), false),
        };
        let w = &self.fuzz_accounts;
        let (mint, bin, campaign_key, redemption) =
            (w.mint, w.bin, w.campaign, pda(&[SEED_PREFIX, b"redemption", w.bin.as_ref()]));
        let unallocated = self.campaign().unallocated;
        let balance = self.token_amount(&get_associated_token_address(&actor, &mint));
        // §4.6 (D2 Part 1): redemption burns every token outside the reserve.
        let reserve_key = self.fuzz_accounts.reserve;
        let outstanding = self.mint_supply(&mint) - self.token_amount(&reserve_key);
        // The redeemer's limit: usually what is outstanding or no limit, sometimes below it.
        let max_tokens_to_burn = match self.trident.random_from_range(0..6u8) {
            0 => outstanding.saturating_sub(1),
            1 => self.trident.random_from_range(0..=outstanding),
            2 => u64::MAX,
            _ => outstanding,
        };
        let w = &self.fuzz_accounts;
        let expected = !own
            && w.status == Status::Active
            && (w.closed || unallocated == 0)
            && outstanding > 0
            && max_tokens_to_burn >= outstanding
            && balance >= outstanding;
        let ix = bins_ix(
            accounts::RedeemBin {
                redeemer: actor,
                recipient,
                config: w.config,
                bin,
                campaign: campaign_key,
                reward_mint: mint,
                reserve: w.reserve,
                redeemer_token: get_associated_token_address(&actor, &mint),
                bin_asset: w.bin_asset,
                redemption,
                mpl_core_program: mpl_core::ID,
                token_program: spl_token::ID,
                system_program: system_program::ID,
                bin_collection: None,
            },
            instruction::RedeemBin { max_tokens_to_burn },
        );
        if self.run(&[ix], "redeem_bin", expected, &[redemption]) {
            let w = &mut self.fuzz_accounts;
            w.status = Status::Redeemed;
            w.closed = true;
            w.redeemed += outstanding;
            w.recipient = recipient;
        }
        self.check("redeem_bin");
    }

    /// `return_unclaimed_bin` by anyone (§4.9), sometimes after every holder gave up their tokens
    /// to the reserve, sometimes naming the wrong recovery account.
    #[flow]
    fn return_unclaimed(&mut self) {
        if self.fuzz_accounts.closed && self.trident.random_from_range(0..2u8) == 0 {
            self.abandon_all_tokens();
        }
        let actor = self.pick_actor(false);
        let recovery = if self.trident.random_from_range(0..6u8) == 0 { actor } else { self.fuzz_accounts.recovery };
        let (mint, reserve_key) = (self.fuzz_accounts.mint, self.fuzz_accounts.reserve);
        let outstanding = self.mint_supply(&mint) - self.token_amount(&reserve_key);
        let w = &self.fuzz_accounts;
        let expected = w.status == Status::Active && w.closed && outstanding == 0 && recovery == w.recovery;
        let ix = bins_ix(
            accounts::ReturnUnclaimedBin {
                caller: actor,
                config: w.config,
                bin: w.bin,
                campaign: w.campaign,
                reward_mint: w.mint,
                reserve: w.reserve,
                bin_asset: w.bin_asset,
                recovery,
                mpl_core_program: mpl_core::ID,
                system_program: system_program::ID,
                bin_collection: None,
            },
            instruction::ReturnUnclaimedBin {},
        );
        if self.run(&[ix], "return_unclaimed_bin", expected, &[]) {
            self.fuzz_accounts.status = Status::Returned;
        }
        self.check("return_unclaimed_bin");
    }

    /// What holders do outside the program: burn reward tokens (E in §5), send them to the
    /// reserve, or pass them on. Sometimes more than they hold.
    #[flow]
    fn holder_moves(&mut self) {
        let from = self.pick_actor(false);
        let mint = self.fuzz_accounts.mint;
        let source = get_associated_token_address(&from, &mint);
        let balance = self.token_amount(&source);
        if balance == 0 {
            return;
        }
        let amount = if self.trident.random_from_range(0..8u8) == 0 { balance + 1 } else { self.trident.random_from_range(1..=balance) };
        let expected = amount <= balance;
        let (ix, label, burn) = match self.trident.random_from_range(0..3u8) {
            0 => (spl_token::instruction::burn(&spl_token::ID, &source, &mint, &from, &[], amount).unwrap(), "holder burn", true),
            1 => (
                spl_token::instruction::transfer(&spl_token::ID, &source, &self.fuzz_accounts.reserve, &from, &[], amount).unwrap(),
                "holder sends to reserve",
                false,
            ),
            _ => {
                let to = self.pick_actor(false);
                if !self.fuzz_accounts.users.contains(&to) && !self.fuzz_accounts.other_holders.contains(&to) {
                    self.fuzz_accounts.other_holders.push(to);
                }
                let dest = get_associated_token_address(&to, &mint);
                let admin = self.fuzz_accounts.admin;
                let create = spl_associated_token_account::instruction::create_associated_token_account_idempotent(&admin, &to, &mint, &spl_token::ID);
                self.must(&[create], "holder: recipient account");
                (spl_token::instruction::transfer(&spl_token::ID, &source, &dest, &from, &[], amount).unwrap(), "holder transfer", false)
            }
        };
        if self.run(&[ix], label, expected, &[]) && burn {
            self.fuzz_accounts.holder_burned += amount;
        }
        self.check(label);
    }

    /// Time passes: sometimes past permit deadlines and `close_after`.
    #[flow]
    fn time_passes(&mut self) {
        let seconds = match self.trident.random_from_range(0..4u8) {
            0 => self.trident.random_from_range(1..=60i64),
            1 => self.trident.random_from_range(60..=3_600i64),
            2 => self.trident.random_from_range(3_600..=86_400i64),
            _ => 0,
        };
        self.trident.forward_in_time(seconds);
        self.check("time passes");
    }

    #[end]
    fn end(&mut self) {
        self.check("end");
    }
}

// -------------------------------------------------------------------------------------------
// Intake
// -------------------------------------------------------------------------------------------

impl FuzzTest {
    fn intake_inner(&mut self, swap: bool) {
        let aimed: Vec<(Pubkey, Pubkey)> = self
            .fuzz_accounts
            .permits
            .values()
            .filter(|p| !p.used && !p.revoked && self.source_by_key(&p.source).is_some())
            .map(|p| (p.source, p.owner))
            .collect();
        let (idx, actor) = if !aimed.is_empty() && self.trident.random_from_range(0..10u8) < 8 {
            let (source, owner) = aimed[self.trident.random_from_range(0..aimed.len())];
            let idx = self.fuzz_accounts.sources.iter().position(|s| s.key == source).unwrap();
            let actor = if self.trident.random_from_range(0..10u8) < 9 { owner } else { self.pick_actor(false) };
            (idx, actor)
        } else {
            (self.trident.random_from_range(0..self.fuzz_accounts.sources.len()), self.pick_actor(false))
        };
        let src = self.fuzz_accounts.sources[idx].clone();
        // The latest revision of the source's permit chain, or now and then an older one: an
        // intake prepared before the admin replaced it.
        let chain = (src.key, if src.kind == Kind::Tokens { actor } else { Pubkey::default() });
        let latest = self.fuzz_accounts.latest.get(&chain).copied().unwrap_or(0);
        let revision = if latest > 0 && self.trident.random_from_range(0..4u8) == 0 {
            self.trident.random_from_range(0..latest)
        } else {
            latest
        };
        let w = &self.fuzz_accounts;
        let owner_token = get_associated_token_address(&actor, &w.mint);
        let (permit, receipt, ix) = match src.kind {
            Kind::Core => {
                let permit = permit_address(&w.campaign, &src.key, None, revision);
                let receipt = pda(&[SEED_PREFIX, b"receipt", src.key.as_ref()]);
                let ix = bins_ix(
                    accounts::RetireAndReward {
                        owner: actor,
                        config: w.config,
                        bin: w.bin,
                        campaign: w.campaign,
                        permit,
                        source_asset: src.key,
                        receipt,
                        reward_mint: w.mint,
                        reserve: w.reserve,
                        owner_token,
                        mpl_core_program: mpl_core::ID,
                        token_program: spl_token::ID,
                        associated_token_program: spl_associated_token_account::ID,
                        system_program: system_program::ID,
                    },
                    instruction::RetireAndReward {},
                );
                (permit, receipt, ix)
            }
            Kind::Nft | Kind::Pnft => {
                let permit = permit_address(&w.campaign, &src.key, None, revision);
                let receipt = pda(&[SEED_PREFIX, b"receipt", src.key.as_ref()]);
                let nft_token = get_associated_token_address(&actor, &src.key);
                let ix = bins_ix(
                    accounts::RetireMetadataNftAndReward {
                        owner: actor,
                        config: w.config,
                        bin: w.bin,
                        campaign: w.campaign,
                        permit,
                        nft_mint: src.key,
                        nft_token,
                        metadata: Metadata::find_pda(&src.key).0,
                        edition: MasterEdition::find_pda(&src.key).0,
                        token_record: (src.kind == Kind::Pnft).then(|| TokenRecord::find_pda(&src.key, &nft_token).0),
                        collection_metadata: None,
                        receipt,
                        reward_mint: w.mint,
                        reserve: w.reserve,
                        owner_token,
                        token_metadata_program: mpl_token_metadata::ID,
                        sysvar_instructions: solana_sdk::sysvar::instructions::ID,
                        token_program: spl_token::ID,
                        associated_token_program: spl_associated_token_account::ID,
                        system_program: system_program::ID,
                    },
                    instruction::RetireMetadataNftAndReward {},
                );
                (permit, receipt, ix)
            }
            Kind::Tokens => {
                let permit = permit_address(&w.campaign, &src.key, Some(&actor), revision);
                let receipt = pda(&[SEED_PREFIX, b"token-receipt", permit.as_ref()]);
                let ix = bins_ix(
                    accounts::RetireTokensAndReward {
                        owner: actor,
                        config: w.config,
                        bin: w.bin,
                        campaign: w.campaign,
                        permit,
                        mint: src.key,
                        source_token: get_associated_token_address(&actor, &src.key),
                        receipt,
                        reward_mint: w.mint,
                        reserve: w.reserve,
                        owner_token,
                        token_program: spl_token::ID,
                        associated_token_program: spl_associated_token_account::ID,
                        system_program: system_program::ID,
                    },
                    instruction::RetireTokensAndReward {},
                );
                (permit, receipt, ix)
            }
        };

        // The model's verdict for the unchanged instruction.
        let now = self.trident.get_current_timestamp();
        let unallocated = self.campaign().unallocated;
        let w = &self.fuzz_accounts;
        let pm = w.permits.get(&permit).cloned();
        let open = !w.paused && w.status == Status::Active && !w.closed;
        let permit_ok = pm
            .as_ref()
            .is_some_and(|p| p.owner == actor && !p.used && !p.revoked && now < p.deadline && p.reward <= unallocated);
        let holds = !src.retired
            && src.owner == actor
            && match src.kind {
                Kind::Tokens => pm.as_ref().is_some_and(|p| src.held >= p.amount),
                _ => true,
            };
        let mut expected = open && permit_ok && holds;
        // The model's reason, so the metrics table shows which paths the run reached.
        let reason = if expected {
            "expected to pass"
        } else if w.paused {
            "paused"
        } else if !open {
            "campaign over"
        } else if pm.is_none() {
            "no permit"
        } else if pm.as_ref().is_some_and(|p| p.owner != actor) {
            "not the permit's owner"
        } else if pm.as_ref().is_some_and(|p| p.used) {
            "permit used"
        } else if pm.as_ref().is_some_and(|p| p.revoked) {
            "permit revoked"
        } else if pm.as_ref().is_some_and(|p| now >= p.deadline) {
            "permit expired"
        } else if pm.as_ref().is_some_and(|p| p.reward > unallocated) {
            "over budget"
        } else {
            "does not hold it"
        };

        let mut ix = ix;
        let mut label = format!("intake {:?}: {reason}", src.kind);
        if swap {
            let mutable: Vec<usize> = (0..ix.accounts.len()).filter(|&i| ix.accounts[i].pubkey != bitkoko_bins::ID).collect();
            let at = mutable[self.trident.random_from_range(0..mutable.len())];
            let original = ix.accounts[at].pubkey;
            // The latest permit of this source's chain is the CORRECT account whenever the intake was
            // prepared with an older revision: swapping it in would build a valid intake, which the
            // program rightly accepts. Never pick it, so every swap stays a real substitution.
            let owner_for_chain = (src.kind == Kind::Tokens).then_some(actor);
            let latest_permit = permit_address(&self.fuzz_accounts.campaign, &src.key, owner_for_chain.as_ref(), latest);
            let mut replacement = self.pick_other_address(&original);
            while replacement == latest_permit {
                replacement = self.pick_other_address(&original);
            }
            ix.accounts[at].pubkey = replacement;
            expected = false;
            label = format!("intake {:?}, account {at} swapped", src.kind);
        }

        let watch = [permit, receipt, src.key, src.token, owner_token];
        if self.run(&[ix], &label, expected, &watch) {
            let pm = pm.expect("a successful intake had a permit");
            let w = &mut self.fuzz_accounts;
            w.permits.get_mut(&permit).unwrap().used = true;
            w.paid += pm.reward;
            w.receipts.push(receipt);
            let s = &mut w.sources[idx];
            match s.kind {
                Kind::Tokens => {
                    s.held -= pm.amount;
                    s.supply -= pm.amount;
                    s.retired = s.held == 0;
                }
                _ => {
                    s.held = 0;
                    s.supply = 0;
                    s.retired = true;
                }
            }
        }
    }
}

// -------------------------------------------------------------------------------------------
// Running transactions against the model
// -------------------------------------------------------------------------------------------

impl FuzzTest {
    /// Runs `ixs` and panics (a finding, reported with its seed) unless the program's verdict
    /// matches `expected`. A rejected transaction must leave every watched account as it was.
    fn run(&mut self, ixs: &[Instruction], label: &str, expected: bool, extra_watch: &[Pubkey]) -> bool {
        let watch = self.watched(extra_watch);
        let before = self.snapshot(&watch);
        let result = self.trident.process_transaction(ixs, Some(label));
        let ok = result.is_success();
        if ok != expected {
            let logs = result.logs();
            let tail: Vec<&str> = logs.lines().rev().take(4).collect();
            eprintln!(
                "FINDING (verdict) {label}: the program {} it, the model expected it to be {}. Last logs: {}",
                if ok { "accepted" } else { "rejected" },
                if expected { "accepted" } else { "rejected" },
                tail.into_iter().rev().collect::<Vec<_>>().join(" | ")
            );
            panic!(
                "{label}: the program {} it, the model expected it to be {}.\n{}",
                if ok { "accepted" } else { "rejected" },
                if expected { "accepted" } else { "rejected" },
                result.logs()
            );
        }
        if !ok && self.snapshot(&watch) != before {
            eprintln!("FINDING (rollback) {label}: a rejected transaction changed state");
            panic!("{label}: a rejected transaction changed state");
        }
        ok
    }

    /// Setup transactions that must succeed.
    fn must(&mut self, ixs: &[Instruction], label: &str) {
        let result = self.trident.process_transaction(ixs, Some(label));
        if !result.is_success() {
            eprintln!("HARNESS ERROR {label} failed:\n{}", result.logs());
            panic!("{label} failed during setup");
        }
    }

    fn watched(&self, extra: &[Pubkey]) -> Vec<Pubkey> {
        let w = &self.fuzz_accounts;
        let mut keys = vec![w.config, w.bin, w.campaign, w.reserve, w.mint, w.bin_asset];
        keys.extend(w.users.iter().map(|u| get_associated_token_address(u, &w.mint)));
        keys.extend(w.permits.keys().copied());
        keys.extend(w.receipts.iter().copied());
        keys.extend(extra.iter().copied());
        keys
    }

    fn snapshot(&mut self, keys: &[Pubkey]) -> Vec<(u64, Pubkey, Vec<u8>)> {
        keys.iter()
            .map(|k| {
                let a = self.trident.get_account(k);
                (a.lamports(), *a.owner(), a.data().to_vec())
            })
            .collect()
    }
}

// -------------------------------------------------------------------------------------------
// Invariants (spec §5, §6)
// -------------------------------------------------------------------------------------------

impl FuzzTest {
    /// Runs the checks and, if one fails, prints it to stderr before Trident catches the panic:
    /// in parallel mode Trident reports panics only through its progress bar, which is silent
    /// when the output is not a terminal.
    fn check(&mut self, after: &str) {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.check_inner(after)));
        if let Err(panic) = result {
            let message = panic
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| panic.downcast_ref::<&str>().map(|s| s.to_string()))
                .unwrap_or_default();
            eprintln!("FINDING (invariant) {message}");
            std::panic::resume_unwind(panic);
        }
    }

    fn check_inner(&mut self, after: &str) {
        let w = &self.fuzz_accounts;
        if w.users.is_empty() {
            return; // setup did not finish
        }
        let (budget, mint, reserve_key, bin_key, bin_asset) = (w.budget, w.mint, w.reserve, w.bin, w.bin_asset);
        let campaign = self.campaign();
        let bin: Bin = self.read(&bin_key).expect("bin");
        let reserve = self.token_amount(&reserve_key);
        let supply = self.mint_supply(&mint);
        let mut holder_keys = self.fuzz_accounts.users.clone();
        holder_keys.extend(self.fuzz_accounts.other_holders.iter().copied());
        let holders: u64 = holder_keys
            .iter()
            .map(|u| self.token_amount(&get_associated_token_address(u, &mint)))
            .sum();
        let w = &self.fuzz_accounts;
        let ctx = |what: &str| format!("after {after}: {what}");

        if !w.closed {
            assert_eq!(campaign.status, CampaignStatus::Active, "{}", ctx("campaign status"));
            assert_eq!(campaign.budget, budget, "{}", ctx("B = C"));
            assert_eq!(campaign.unallocated + campaign.paid, budget, "{}", ctx("B = U + P"));
            assert!(reserve >= campaign.unallocated, "{}", ctx("reserve >= U"));
        } else {
            assert_eq!(campaign.status, CampaignStatus::Closed, "{}", ctx("campaign closed"));
            assert_eq!(campaign.unallocated, 0, "{}", ctx("U = 0 after close"));
            assert_eq!(campaign.burned_at_close, w.burned_at_close, "{}", ctx("burned at close"));
        }
        assert_eq!(campaign.paid, w.paid, "{}", ctx("P = sum of rewards paid"));
        assert_eq!(supply, budget - w.burned_at_close - w.redeemed - w.holder_burned, "{}", ctx("S = C - burned at close - D - E"));
        assert_eq!(supply, reserve + holders, "{}", ctx("supply = reserve + holders"));
        if w.status == Status::Active {
            assert!(supply - reserve <= w.cost, "{}", ctx("tokens outstanding never exceed the cost"));
        }
        assert_eq!(bin.cost, w.cost, "{}", ctx("Bin cost"));
        assert_eq!(bin.receipt_count, w.receipts.len() as u64, "{}", ctx("receipt count"));

        let expected_status = match w.status {
            Status::Active => BinStatus::Active,
            Status::Redeemed => BinStatus::Redeemed,
            Status::Returned => BinStatus::Returned,
        };
        assert_eq!(bin.status, expected_status, "{}", ctx("Bin status"));
        let custodian = match w.status {
            Status::Active => bin_key,
            Status::Redeemed => w.recipient,
            Status::Returned => w.recovery,
        };
        assert_eq!(self.core_owner(&bin_asset), Some(custodian), "{}", ctx("Bin asset custody"));
        let bin_account = self.trident.get_account(&bin_asset);
        assert_eq!(bin_account.data().get(33), Some(&0u8), "{}", ctx("the Bin has no update authority (D7)"));

        // §6: the history chain recomputed from the receipts, in order.
        let mut head = [0u8; 32];
        for (i, key) in self.fuzz_accounts.receipts.clone().iter().enumerate() {
            let receipt: RetirementReceipt = self.read(key).expect("receipt");
            assert_eq!(receipt.sequence, i as u64 + 1, "{}", ctx("receipt sequence"));
            assert_eq!(receipt.prior_head, head, "{}", ctx("receipt prior head"));
            let mut data = Vec::new();
            receipt.serialize(&mut data).unwrap();
            head = hashv(&[HISTORY_DOMAIN, &head, key.as_ref(), hashv(&[&data]).as_ref()]).to_bytes();
        }
        assert_eq!(bin.history_head, head, "{}", ctx("history head"));

        // Every permit is as the model says: terms fixed, `used` and `revoked` as recorded.
        for (key, model) in self.fuzz_accounts.permits.clone() {
            if model.token {
                let p: bitkoko_bins::state::TokenPermit = self.read(&key).expect("token permit");
                assert_eq!(
                    (p.mint, p.owner, p.amount, p.reward, p.deadline, p.revision, p.used, p.revoked),
                    (model.source, model.owner, model.amount, model.reward, model.deadline, model.revision, model.used, model.revoked),
                    "{}",
                    ctx("token permit")
                );
            } else {
                let p: bitkoko_bins::state::Permit = self.read(&key).expect("permit");
                assert_eq!(
                    (p.source_asset, p.owner, p.reward, p.deadline, p.revision, p.used, p.revoked),
                    (model.source, model.owner, model.reward, model.deadline, model.revision, model.used, model.revoked),
                    "{}",
                    ctx("permit")
                );
            }
        }

        // Every source is exactly as the model says: retired ones destroyed, the rest intact.
        for s in self.fuzz_accounts.sources.clone() {
            match s.kind {
                Kind::Core => {
                    let owner = self.core_owner(&s.key);
                    assert_eq!(owner, (!s.retired).then_some(s.owner), "{}", ctx("Core source state"));
                }
                _ => assert_eq!(self.mint_supply(&s.key), s.supply, "{}", ctx("NFT or token source supply")),
            }
        }
    }
}

// -------------------------------------------------------------------------------------------
// Picking actors and inputs
// -------------------------------------------------------------------------------------------

impl FuzzTest {
    /// A user, the admin (if `admin_likely`, most of the time) or a stranger.
    fn pick_actor(&mut self, admin_likely: bool) -> Pubkey {
        let roll = self.trident.random_from_range(0..10u8);
        let w = &self.fuzz_accounts;
        if admin_likely && roll < 7 {
            return w.admin;
        }
        if roll == 9 {
            return self.trident.random_pubkey();
        }
        let i = self.trident.random_from_range(0..self.fuzz_accounts.users.len());
        self.fuzz_accounts.users[i]
    }

    /// Mostly a junk source; sometimes the Bin, the reward mint or a random address.
    fn pick_permit_source(&mut self) -> Pubkey {
        match self.trident.random_from_range(0..20u8) {
            0 => self.fuzz_accounts.bin_asset,
            1 => self.fuzz_accounts.mint,
            2 => self.trident.random_pubkey(),
            _ => {
                let i = self.trident.random_from_range(0..self.fuzz_accounts.sources.len());
                self.fuzz_accounts.sources[i].key
            }
        }
    }

    /// The source's owner most of the time, otherwise another user.
    fn pick_owner_for(&mut self, source: &Pubkey) -> Pubkey {
        let owner = self.source_by_key(source).map(|s| s.owner);
        if let Some(owner) = owner {
            if self.trident.random_from_range(0..4u8) > 0 {
                return owner;
            }
        }
        let i = self.trident.random_from_range(0..self.fuzz_accounts.users.len());
        self.fuzz_accounts.users[i]
    }

    fn random_reward(&mut self) -> u64 {
        match self.trident.random_from_range(0..12u8) {
            0 => 0,
            1 => self.fuzz_accounts.budget + self.trident.random_from_range(0..=10u64),
            2 | 3 => self.trident.random_from_range(1..=(self.fuzz_accounts.budget / 3).max(1)),
            _ => self.trident.random_from_range(1..=(self.fuzz_accounts.budget / 12).max(1)),
        }
    }

    /// Any other address the harness knows, or a fresh one.
    fn pick_other_address(&mut self, original: &Pubkey) -> Pubkey {
        let w = &self.fuzz_accounts;
        let mut pool: Vec<Pubkey> = vec![
            w.admin,
            w.mint,
            w.reserve,
            w.config,
            w.bin,
            w.campaign,
            w.bin_asset,
            system_program::ID,
            spl_token::ID,
            spl_associated_token_account::ID,
            mpl_core::ID,
            mpl_token_metadata::ID,
        ];
        pool.extend(w.users.iter().copied());
        pool.extend(w.users.iter().map(|u| get_associated_token_address(u, &w.mint)));
        pool.extend(w.sources.iter().flat_map(|s| [s.key, s.token]));
        pool.extend(w.permits.keys().copied());
        pool.extend(w.receipts.iter().copied());
        pool.retain(|k| k != original && *k != Pubkey::default());
        if self.trident.random_from_range(0..5u8) == 0 {
            return self.trident.random_pubkey();
        }
        pool[self.trident.random_from_range(0..pool.len())]
    }

    /// Every holder the harness knows sends all its reward tokens to the reserve.
    fn abandon_all_tokens(&mut self) {
        let (mint, reserve) = (self.fuzz_accounts.mint, self.fuzz_accounts.reserve);
        let mut holders = self.fuzz_accounts.users.clone();
        holders.extend(self.fuzz_accounts.other_holders.iter().copied());
        for holder in holders {
            let from = get_associated_token_address(&holder, &mint);
            let amount = self.token_amount(&from);
            if amount > 0 {
                let ix = spl_token::instruction::transfer(&spl_token::ID, &from, &reserve, &holder, &[], amount).unwrap();
                self.must(&[ix], "abandon: transfer to the reserve");
            }
        }
    }

    fn gather_tokens_to(&mut self, to: &Pubkey) {
        let mint = self.fuzz_accounts.mint;
        if !self.fuzz_accounts.users.contains(to) && !self.fuzz_accounts.other_holders.contains(to) {
            // A stranger collecting every token would hold SOL for fees and rent too.
            self.fuzz_accounts.other_holders.push(*to);
            self.trident.airdrop(to, LAMPORTS_PER_SOL);
        }
        let dest = get_associated_token_address(to, &mint);
        let admin = self.fuzz_accounts.admin;
        let create = spl_associated_token_account::instruction::create_associated_token_account_idempotent(&admin, to, &mint, &spl_token::ID);
        self.must(&[create], "gather: account");
        for user in self.fuzz_accounts.users.clone() {
            let from = get_associated_token_address(&user, &mint);
            let amount = self.token_amount(&from);
            if user != *to && amount > 0 {
                let ix = spl_token::instruction::transfer(&spl_token::ID, &from, &dest, &user, &[], amount).unwrap();
                self.must(&[ix], "gather: transfer");
            }
        }
    }

    /// A permit from the model, mostly the latest of its chain; None before any exists.
    fn pick_permit(&mut self) -> Option<(Pubkey, PermitModel)> {
        let mut all: Vec<(Pubkey, PermitModel)> = self.fuzz_accounts.permits.iter().map(|(k, v)| (*k, v.clone())).collect();
        if all.is_empty() {
            return None;
        }
        all.sort_by_key(|(k, _)| *k); // HashMap order is not reproducible from the seed
        let latest: Vec<(Pubkey, PermitModel)> =
            all.iter().filter(|(_, p)| self.fuzz_accounts.latest[&p.chain()] == p.revision).cloned().collect();
        let pool = if !latest.is_empty() && self.trident.random_from_range(0..5u8) > 0 { latest } else { all };
        Some(pool[self.trident.random_from_range(0..pool.len())].clone())
    }

    fn source_by_key(&self, key: &Pubkey) -> Option<&Source> {
        self.fuzz_accounts.sources.iter().find(|s| s.key == *key)
    }

    fn open_for_permits(&self) -> bool {
        let w = &self.fuzz_accounts;
        !w.paused && w.status == Status::Active && !w.closed
    }
}

// -------------------------------------------------------------------------------------------
// Chain reads and junk
// -------------------------------------------------------------------------------------------

impl FuzzTest {
    fn read<T: AccountDeserialize>(&mut self, key: &Pubkey) -> Option<T> {
        let account = self.trident.get_account(key);
        let mut data = account.data();
        if data.is_empty() {
            return None;
        }
        T::try_deserialize(&mut data).ok()
    }

    fn campaign(&mut self) -> Campaign {
        let key = self.fuzz_accounts.campaign;
        self.read(&key).expect("campaign")
    }

    fn token_amount(&mut self, key: &Pubkey) -> u64 {
        self.read::<TokenAccount>(key).map_or(0, |a| a.amount)
    }

    fn mint_supply(&mut self, key: &Pubkey) -> u64 {
        self.read::<Mint>(key).map_or(0, |m| m.supply)
    }

    /// The owner of a live Core asset; None once burned or if it is not one.
    fn core_owner(&mut self, key: &Pubkey) -> Option<Pubkey> {
        let account = self.trident.get_account(key);
        let data = account.data();
        (account.owner() == &mpl_core::ID && data.len() > 33 && data[0] == 1).then(|| Pubkey::try_from(&data[1..33]).unwrap())
    }

    fn core_asset(&mut self, payer: &Pubkey, owner: &Pubkey) -> Pubkey {
        let asset = self.trident.random_pubkey();
        let ix = mpl_core::instructions::CreateV1Builder::new()
            .asset(asset)
            .payer(*payer)
            .owner(Some(*owner))
            .name("junk".to_string())
            .uri("https://example.invalid/junk.json".to_string())
            .instruction();
        self.must(&[ix], "setup: Core asset");
        asset
    }

    fn metadata_nft(&mut self, payer: &Pubkey, owner: &Pubkey, programmable: bool) -> Source {
        let mint = self.trident.random_pubkey();
        let token = get_associated_token_address(owner, &mint);
        let (metadata, edition) = (Metadata::find_pda(&mint).0, MasterEdition::find_pda(&mint).0);
        let token_record = programmable.then(|| TokenRecord::find_pda(&mint, &token).0);
        let create = TmCreateV1::new()
            .metadata(metadata)
            .master_edition(Some(edition))
            .mint(mint, true)
            .authority(*payer)
            .payer(*payer)
            .update_authority(*payer, true)
            .spl_token_program(Some(spl_token::ID))
            .name("junk".to_string())
            .uri("https://example.invalid/junk.json".to_string())
            .seller_fee_basis_points(0)
            .token_standard(if programmable { TokenStandard::ProgrammableNonFungible } else { TokenStandard::NonFungible })
            .print_supply(PrintSupply::Zero)
            .instruction();
        let mint_to = TmMintV1::new()
            .token(token)
            .token_owner(Some(*owner))
            .metadata(metadata)
            .master_edition(Some(edition))
            .token_record(token_record)
            .mint(mint)
            .authority(*payer)
            .payer(*payer)
            .amount(1)
            .instruction();
        self.must(&[create, mint_to], "setup: Token Metadata NFT");
        Source { kind: if programmable { Kind::Pnft } else { Kind::Nft }, key: mint, owner: *owner, token, held: 1, supply: 1, retired: false }
    }

    fn junk_tokens(&mut self, authority: &Pubkey, owner: &Pubkey) -> Source {
        let mint = self.trident.random_pubkey();
        let decimals = self.trident.random_from_range(0..=9u8);
        let amount = self.trident.random_from_range(1..=1_000_000_000u64);
        let token = get_associated_token_address(owner, &mint);
        let ixs = [
            solana_sdk::system_instruction::create_account(authority, &mint, 1_461_600, MINT_LEN as u64, &spl_token::ID),
            spl_token::instruction::initialize_mint2(&spl_token::ID, &mint, authority, None, decimals).unwrap(),
            spl_associated_token_account::instruction::create_associated_token_account(authority, owner, &mint, &spl_token::ID),
            spl_token::instruction::mint_to(&spl_token::ID, &mint, &token, authority, &[], amount).unwrap(),
        ];
        self.must(&ixs, "setup: junk tokens");
        Source { kind: Kind::Tokens, key: mint, owner: *owner, token, held: amount, supply: amount, retired: false }
    }
}

fn main() {
    let iterations = std::env::var("BINS_FUZZ_ITERATIONS").ok().and_then(|v| v.parse().ok()).unwrap_or(500);
    let flows = std::env::var("BINS_FUZZ_FLOWS").ok().and_then(|v| v.parse().ok()).unwrap_or(100);
    FuzzTest::fuzz(iterations, flows);
}
