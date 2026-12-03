//! The fraction keeper against the real programs: the built `bitkoko_bins.so` and `bitkoko_fractions.so`, and Metaplex
//! Core and MPL-Hybrid as dumped from mainnet (`scripts/fetch-fixtures.sh`, pinned). Holders swap through MPL-Hybrid's own
//! `capture_v1` and `release_v1`, encoded by hand from its source as in `bitkoko_bins/tests/mpl_hybrid_fractions.rs`.
//! Spec: docs/FRACTION-KEEPER.md.

#[path = "../../bitkoko_bins/tests/common/mod.rs"]
mod common;

use anchor_lang::prelude::{borsh, AccountMeta};
use anchor_lang::{AnchorSerialize, InstructionData, ToAccountMetas};
use bitkoko_fractions::{Fractions, MAX_FRACTIONS, MPL_HYBRID, SEED_PREFIX as KEEPER_PREFIX};
use common::*;
use mpl_core::accounts::{BaseAssetV1, BaseCollectionV1};
use mpl_core::fetch_plugin;
use mpl_core::instructions::{
    AddCollectionPluginV1Builder, AddPluginV1Builder, BurnV1Builder, CreateV1Builder, TransferV1Builder, UpdateCollectionV1Builder,
    UpdatePluginV1Builder,
};
use mpl_core::types::{Attribute, Attributes, FreezeDelegate, Plugin, PluginAuthority, PluginType, UpdateAuthority, UpdateDelegate};
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_sha256_hasher::hashv;

const HYBRID_SO: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/mpl_hybrid.so");
const KEEPER_SO: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/bitkoko_fractions.so");
const HYBRID_FEE_WALLET: Pubkey = anchor_lang::pubkey!("GjF4LqmEhV33riVyAwHwiEeAHx4XXFn2yMY3fmMigoP3");
const SLOT_HASHES: Pubkey = anchor_lang::pubkey!("SysvarS1otHashes111111111111111111111111111");
/// MPL-Hybrid's fixed fee on every capture and release.
const PROTOCOL_FEE: u64 = 5_000_000;

fn keeper_pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &bitkoko_fractions::ID).0
}

fn hybrid_ix(name: &str, args: impl AnchorSerialize, accounts: Vec<AccountMeta>) -> Instruction {
    let mut data = hashv(&[format!("global:{name}").as_bytes()]).to_bytes()[..8].to_vec();
    args.serialize(&mut data).unwrap();
    Instruction { program_id: MPL_HYBRID, accounts, data }
}

#[derive(AnchorSerialize)]
struct NoArgs {}

#[derive(AnchorSerialize, Default)]
struct UpdateEscrowV1Ix {
    name: Option<String>,
    uri: Option<String>,
    max: Option<u64>,
    min: Option<u64>,
    amount: Option<u64>,
    fee_amount: Option<u64>,
    sol_fee_amount: Option<u64>,
    path: Option<u16>,
}

#[derive(AnchorSerialize)]
struct MigrateTokensV1Ix {
    amount: u64,
}

/// The keeper's addresses for a Bin.
#[derive(Clone, Copy)]
struct Addresses {
    state: Pubkey,
    authority: Pubkey,
    collection: Pubkey,
    escrow: Pubkey,
}

impl Addresses {
    fn for_bin(bin: &Pubkey) -> Self {
        let collection = keeper_pda(&[KEEPER_PREFIX, b"collection", bin.as_ref()]);
        Addresses {
            state: keeper_pda(&[KEEPER_PREFIX, b"fractions", bin.as_ref()]),
            authority: keeper_pda(&[KEEPER_PREFIX, b"authority", bin.as_ref()]),
            collection,
            escrow: Pubkey::find_program_address(&[b"escrow", collection.as_ref()], &MPL_HYBRID).0,
        }
    }
}

fn share_address(bin: &Pubkey, number: u16) -> Pubkey {
    keeper_pda(&[KEEPER_PREFIX, b"fraction", bin.as_ref(), &number.to_le_bytes()])
}

struct Terms {
    k: u64,
    n: u16,
}

/// A Bins pilot with the keeper and MPL-Hybrid loaded.
struct Keeper {
    pilot: Pilot,
    a: Addresses,
    k: u64,
    n: u16,
}

fn load(pilot: &mut Pilot) {
    pilot.svm.add_program_from_file(MPL_HYBRID, HYBRID_SO).expect("run scripts/fetch-fixtures.sh first");
    pilot.svm.add_program_from_file(bitkoko_fractions::ID, KEEPER_SO).expect("build bitkoko_fractions first: see protocol/bins/README.md");
}

fn setup_ix(pilot: &Pilot, signer: &Pubkey, mint: &Pubkey, t: &Terms, name: &str) -> Instruction {
    let a = Addresses::for_bin(&pilot.p.bin);
    Instruction {
        program_id: bitkoko_fractions::ID,
        accounts: bitkoko_fractions::accounts::Setup {
            admin: *signer,
            config: pilot.p.config,
            bin: pilot.p.bin,
            mint: *mint,
            fractions: a.state,
            authority: a.authority,
            collection: a.collection,
            escrow: a.escrow,
            fee_token_account: get_associated_token_address(&a.authority, mint),
            mpl_core_program: mpl_core::ID,
            mpl_hybrid_program: MPL_HYBRID,
            system_program: anchor_lang::system_program::ID,
            token_program: spl_token::ID,
            associated_token_program: spl_associated_token_account::ID,
        }
        .to_account_metas(None),
        data: bitkoko_fractions::instruction::Setup {
            tokens_per_fraction: t.k,
            fractions: t.n,
            name: name.to_string(),
            collection_uri: "https://arweave.net/collection".to_string(),
            uri: "https://arweave.net/share".to_string(),
        }
        .data(),
    }
}

fn mint_ix(bin: &Pubkey, payer: &Pubkey, numbers: impl IntoIterator<Item = u16>) -> Instruction {
    let a = Addresses::for_bin(bin);
    let mut accounts = bitkoko_fractions::accounts::MintFractions {
        payer: *payer,
        fractions: a.state,
        authority: a.authority,
        collection: a.collection,
        escrow: a.escrow,
        mpl_core_program: mpl_core::ID,
        system_program: anchor_lang::system_program::ID,
    }
    .to_account_metas(None);
    let shares: Vec<Pubkey> = numbers.into_iter().map(|n| share_address(bin, n)).collect();
    let count = shares.len() as u8;
    accounts.extend(shares.into_iter().map(|s| AccountMeta::new(s, false)));
    Instruction { program_id: bitkoko_fractions::ID, accounts, data: bitkoko_fractions::instruction::MintFractions { count }.data() }
}

/// Shares minted per transaction: what fits the default 200,000 compute units with room to spare.
const MINT_BATCH: u16 = 4;

impl Keeper {
    /// A closed Bin with `holdings` tokens retired into holders' wallets, its shares set up and all minted.
    fn closed(holdings: &[u64], t: Terms) -> (Self, Vec<Keypair>) {
        let mut pilot = Pilot::activated(holdings.iter().sum());
        load(&mut pilot);
        let holders: Vec<Keypair> = holdings
            .iter()
            .map(|&h| {
                let holder = pilot.user();
                let junk = pilot.permitted_junk(&holder.pubkey(), h);
                pilot.retire(&holder, &junk).unwrap();
                holder
            })
            .collect();
        pilot.close_by_admin().unwrap();
        let mut keeper = Keeper::set_up(pilot, t);
        keeper.mint_all();
        (keeper, holders)
    }

    fn set_up(mut pilot: Pilot, t: Terms) -> Self {
        let admin = pilot.admin.insecure_clone();
        let ix = setup_ix(&pilot, &admin.pubkey(), &pilot.mint, &t, "Test Art");
        send(&mut pilot.svm, &[ix], &[&admin]).unwrap();
        Keeper { a: Addresses::for_bin(&pilot.p.bin), pilot, k: t.k, n: t.n }
    }

    fn mint_all(&mut self) {
        let payer = funded(&mut self.pilot.svm);
        let mut next = self.state().minted + 1;
        while next <= self.n {
            let last = (next + MINT_BATCH - 1).min(self.n);
            send(&mut self.pilot.svm, &[mint_ix(&self.pilot.p.bin, &payer.pubkey(), next..=last)], &[&payer]).unwrap();
            next = last + 1;
        }
    }

    fn state(&self) -> Fractions {
        read::<Fractions>(&self.pilot.svm, &self.a.state)
    }

    fn share(&self, number: u16) -> Pubkey {
        share_address(&self.pilot.p.bin, number)
    }

    fn swap_accounts(&self, holder: &Pubkey, share: &Pubkey, authority: &Pubkey) -> Vec<AccountMeta> {
        let mint = self.pilot.mint;
        vec![
            AccountMeta::new(*holder, true),
            AccountMeta::new(*authority, false),
            AccountMeta::new(self.a.escrow, false),
            AccountMeta::new(*share, false),
            AccountMeta::new(self.a.collection, false),
            AccountMeta::new(get_associated_token_address(holder, &mint), false),
            AccountMeta::new(get_associated_token_address(&self.a.escrow, &mint), false),
            AccountMeta::new_readonly(mint, false),
            AccountMeta::new(get_associated_token_address(&self.a.authority, &mint), false),
            AccountMeta::new(HYBRID_FEE_WALLET, false),
            AccountMeta::new(self.a.authority, false),
            AccountMeta::new_readonly(SLOT_HASHES, false),
            AccountMeta::new_readonly(mpl_core::ID, false),
            AccountMeta::new_readonly(anchor_lang::system_program::ID, false),
            AccountMeta::new_readonly(spl_token::ID, false),
            AccountMeta::new_readonly(spl_associated_token_account::ID, false),
        ]
    }

    /// k tokens -> the named share. MPL-Hybrid's `authority` account is only checked when metadata rerolls, which this
    /// escrow never does, so the escrow's own address is passed.
    fn capture(&mut self, holder: &Keypair, share: &Pubkey) -> Result<u64, String> {
        let ix = hybrid_ix("capture_v1", NoArgs {}, self.swap_accounts(&holder.pubkey(), share, &self.a.escrow));
        send(&mut self.pilot.svm, &[ix], &[holder])
    }

    /// The share -> k tokens.
    fn release(&mut self, holder: &Keypair, share: &Pubkey) -> Result<u64, String> {
        let ix = hybrid_ix("release_v1", NoArgs {}, self.swap_accounts(&holder.pubkey(), share, &self.a.escrow));
        send(&mut self.pilot.svm, &[ix], &[holder])
    }

    fn escrowed(&self) -> u64 {
        self.pilot.balance(&self.a.escrow)
    }

    fn owner_of(&self, share: &Pubkey) -> Option<Pubkey> {
        self.pilot.svm.get_account(share).filter(|a| a.data.len() > 1).map(|_| asset_owner(&self.pilot.svm, share))
    }

    fn give_share(&mut self, from: &Keypair, to: &Pubkey, share: &Pubkey) -> Result<u64, String> {
        let ix = TransferV1Builder::new().asset(*share).collection(Some(self.a.collection)).payer(from.pubkey()).new_owner(*to).instruction();
        send(&mut self.pilot.svm, &[ix], &[from])
    }

    fn escrow_data(&self) -> Vec<u8> {
        self.pilot.svm.get_account(&self.a.escrow).unwrap().data
    }
}

/// A Core account's plugin of one type, read as the program reads it.
fn with_info<R>(svm: &LiteSVM, address: &Pubkey, read: impl FnOnce(&anchor_lang::prelude::AccountInfo) -> R) -> R {
    let mut account = svm.get_account(address).unwrap();
    let mut lamports = account.lamports;
    let info = anchor_lang::prelude::AccountInfo::new(address, false, false, &mut lamports, &mut account.data, &account.owner, false, 0);
    read(&info)
}

fn share_attributes(svm: &LiteSVM, share: &Pubkey) -> (PluginAuthority, Attributes) {
    with_info(svm, share, |info| {
        let (authority, attributes, _) = fetch_plugin::<BaseAssetV1, Attributes>(info, PluginType::Attributes).unwrap();
        (authority, attributes)
    })
}

fn has_update_delegate(svm: &LiteSVM, collection: &Pubkey) -> bool {
    with_info(svm, collection, |info| fetch_plugin::<BaseCollectionV1, UpdateDelegate>(info, PluginType::UpdateDelegate).is_ok())
}

fn u64_at(data: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(data[at..at + 8].try_into().unwrap())
}

// --- Setup and minting ---

/// The admin sets up 10 shares of 10 tokens: the collection's and the escrow's authority is the keeper's PDA, the escrow
/// swaps at 10 with no fees and no reroll, and every share sits in the escrow with locked attributes.
#[test]
fn setup_makes_an_escrow_no_person_controls_and_mints_the_shares_into_it() {
    let (keeper, _) = Keeper::closed(&[60, 40], Terms { k: 10, n: 10 });
    let svm = &keeper.pilot.svm;
    let a = keeper.a;

    let collection = BaseCollectionV1::from_bytes(&svm.get_account(&a.collection).unwrap().data).unwrap();
    assert_eq!(collection.update_authority, a.authority, "the keeper's PDA holds the collection");
    assert_eq!(collection.name, "Test Art shares");
    assert_eq!((collection.num_minted, collection.current_size), (10, 10));
    assert!(!has_update_delegate(svm, &a.collection), "no delegate can mint into it");

    // EscrowV1: collection 8..40, authority 40..72, token 72..104, fee_location 104..136, empty name and URI,
    // max 144, min 152, amount 160, fee_amount 168, sol_fee_amount 176, count 184, path 192.
    let escrow = keeper.escrow_data();
    assert_eq!(svm.get_account(&a.escrow).unwrap().owner, MPL_HYBRID);
    assert_eq!(&escrow[8..40], a.collection.as_ref());
    assert_eq!(&escrow[40..72], a.authority.as_ref(), "the escrow's authority is the keeper's PDA");
    assert_eq!(&escrow[72..104], keeper.pilot.mint.as_ref(), "it swaps the Bin's token");
    assert_eq!(&escrow[104..136], a.authority.as_ref());
    assert_eq!((u64_at(&escrow, 160), u64_at(&escrow, 168), u64_at(&escrow, 176)), (10, 0, 0), "k = 10, no token fee, no SOL fee");
    assert_eq!(u16::from_le_bytes([escrow[192], escrow[193]]), bitkoko_fractions::PATH_NO_REROLL);

    let state = keeper.state();
    assert_eq!((state.bin, state.mint, state.collection, state.escrow), (keeper.pilot.p.bin, keeper.pilot.mint, a.collection, a.escrow));
    assert_eq!((state.tokens_per_fraction, state.fractions, state.minted), (10, 10, 10));

    for number in 1..=10u16 {
        let share = keeper.share(number);
        let asset = BaseAssetV1::from_bytes(&svm.get_account(&share).unwrap().data).unwrap();
        assert_eq!(asset.owner, a.escrow, "share {number} waits in the escrow");
        assert_eq!(asset.update_authority, UpdateAuthority::Collection(a.collection));
        assert_eq!(asset.name, format!("Test Art share {number} of 10"));
        assert_eq!(asset.uri, "https://arweave.net/share");
        let (authority, attributes) = share_attributes(svm, &share);
        assert_eq!(authority, PluginAuthority::None, "its attributes are locked");
        assert_eq!(
            attributes.attribute_list,
            vec![
                Attribute { key: "Bin".into(), value: keeper.pilot.p.bin.to_string() },
                Attribute { key: "Share".into(), value: number.to_string() },
                Attribute { key: "Shares".into(), value: "10".into() },
                Attribute { key: "Tokens".into(), value: "10".into() },
            ]
        );
    }
}

/// Nothing mints past n, out of order, or at another address; anyone may pay for the next ones.
#[test]
fn shares_mint_in_order_up_to_n_and_no_further() {
    let mut pilot = Pilot::activated(100);
    load(&mut pilot);
    let mut keeper = Keeper::set_up(pilot, Terms { k: 10, n: 10 });
    let bin = keeper.pilot.p.bin;
    let stranger = funded(&mut keeper.pilot.svm);
    let svm = &mut keeper.pilot.svm;

    expect_error(send(svm, &[mint_ix(&bin, &stranger.pubkey(), [2])], &[&stranger]), "WrongFractionAddress");
    expect_error(send(svm, &[mint_ix(&bin, &stranger.pubkey(), [])], &[&stranger]), "AllMinted");
    // Another address in the share's place.
    let mut wrong = mint_ix(&bin, &stranger.pubkey(), [1]);
    let last = wrong.accounts.len() - 1;
    wrong.accounts[last] = AccountMeta::new(Pubkey::new_unique(), false);
    expect_error(send(svm, &[wrong], &[&stranger]), "WrongFractionAddress");

    send(svm, &[mint_ix(&bin, &stranger.pubkey(), 1..=4)], &[&stranger]).unwrap();
    keeper.mint_all();
    assert_eq!(keeper.state().minted, 10);
    let payer = funded(&mut keeper.pilot.svm);
    expect_error(send(&mut keeper.pilot.svm, &[mint_ix(&bin, &payer.pubkey(), [11])], &[&payer]), "AllMinted");
}

/// Only the Bins admin sets up, once, for this deployment's active Bin and its token, within the Bin's supply.
#[test]
fn setup_refuses_anyone_but_the_admin_and_bad_terms() {
    let mut pilot = Pilot::activated(100);
    load(&mut pilot);
    let admin = pilot.admin.insecure_clone();
    let stranger = pilot.user();
    let mint = pilot.mint;
    let try_setup = |pilot: &mut Pilot, signer: &Keypair, mint: &Pubkey, t: Terms, name: &str| {
        let ix = setup_ix(pilot, &signer.pubkey(), mint, &t, name);
        send(&mut pilot.svm, &[ix], &[signer])
    };

    expect_error(try_setup(&mut pilot, &stranger, &mint, Terms { k: 10, n: 10 }, "Test Art"), "NotBinsAdmin");
    let other_mint = create_reward_mint(&mut pilot.svm, &admin, &Pubkey::new_unique(), MintSpec::good(100));
    expect_error(try_setup(&mut pilot, &admin, &other_mint, Terms { k: 10, n: 10 }, "Test Art"), "NotTheRewardMint");
    expect_error(try_setup(&mut pilot, &admin, &mint, Terms { k: 0, n: 10 }, "Test Art"), "BadTerms");
    expect_error(try_setup(&mut pilot, &admin, &mint, Terms { k: 1, n: 0 }, "Test Art"), "BadTerms");
    expect_error(try_setup(&mut pilot, &admin, &mint, Terms { k: 1, n: MAX_FRACTIONS + 1 }, "Test Art"), "BadTerms");
    expect_error(try_setup(&mut pilot, &admin, &mint, Terms { k: 11, n: 10 }, "Test Art"), "MoreThanTheBin");
    expect_error(try_setup(&mut pilot, &admin, &mint, Terms { k: 10, n: 10 }, ""), "BadMetadata");
    expect_error(try_setup(&mut pilot, &admin, &mint, Terms { k: 10, n: 10 }, &"x".repeat(33)), "BadMetadata");

    // During the campaign, against C; then never again.
    try_setup(&mut pilot, &admin, &mint, Terms { k: 1, n: 100 }, "Test Art").unwrap();
    assert!(try_setup(&mut pilot, &admin, &mint, Terms { k: 10, n: 10 }, "Test Art").is_err(), "a Bin's shares are set up once");
}

/// A redeemed Bin has no shares to set up.
#[test]
fn setup_refuses_a_redeemed_bin() {
    let mut pilot = Pilot::activated(10);
    load(&mut pilot);
    let alice = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 10);
    pilot.retire(&alice, &junk).unwrap();
    pilot.close_by_admin().unwrap();
    pilot.redeem(&alice, &alice.pubkey()).unwrap();
    let admin = pilot.admin.insecure_clone();
    let ix = setup_ix(&pilot, &admin.pubkey(), &pilot.mint, &Terms { k: 1, n: 10 }, "Test Art");
    expect_error(send(&mut pilot.svm, &[ix], &[&admin]), "BinNotActive");
}

/// Lamports sent ahead to the collection's, the escrow's or a share's address, and a fee account made ahead, block
/// nothing.
#[test]
fn gifts_to_future_addresses_block_nothing() {
    let mut pilot = Pilot::activated(100);
    load(&mut pilot);
    let a = Addresses::for_bin(&pilot.p.bin);
    let griefer = pilot.user();
    for address in [a.collection, a.escrow, a.authority, share_address(&pilot.p.bin, 1), share_address(&pilot.p.bin, 2)] {
        let gift = solana_system_interface::instruction::transfer(&griefer.pubkey(), &address, 1_000_000);
        send(&mut pilot.svm, &[gift], &[&griefer]).unwrap();
    }
    let fee_account = spl_associated_token_account::instruction::create_associated_token_account(&griefer.pubkey(), &a.authority, &pilot.mint, &spl_token::ID);
    send(&mut pilot.svm, &[fee_account], &[&griefer]).unwrap();

    let mut keeper = Keeper::set_up(pilot, Terms { k: 10, n: 10 });
    keeper.mint_all();
    assert_eq!(keeper.state().minted, 10);
    assert_eq!(keeper.owner_of(&keeper.share(1)), Some(keeper.a.escrow));
    assert!(keeper.pilot.svm.get_balance(&keeper.a.authority).unwrap() >= keeper.pilot.svm.minimum_balance_for_rent_exemption(0));
}

// --- Swaps and reassembly ---

/// Tokens become shares and back at k, the holder names the share, and whoever gathers every share releases them
/// and redeems the Bin through the unchanged Bins program.
#[test]
fn holders_swap_and_whoever_gathers_every_share_redeems_the_bin() {
    let (mut keeper, holders) = Keeper::closed(&[60, 40], Terms { k: 10, n: 10 });
    let (alice, bob) = (holders[0].insecure_clone(), holders[1].insecure_clone());
    let fee_before = keeper.pilot.svm.get_balance(&HYBRID_FEE_WALLET).unwrap_or(0);

    for n in 1..=6 {
        keeper.capture(&alice, &keeper.share(n)).unwrap();
    }
    for n in 7..=10 {
        keeper.capture(&bob, &keeper.share(n)).unwrap();
    }
    assert_eq!((keeper.pilot.balance(&alice.pubkey()), keeper.pilot.balance(&bob.pubkey()), keeper.escrowed()), (0, 0, 100));
    assert_eq!(keeper.owner_of(&keeper.share(7)), Some(bob.pubkey()));
    assert_eq!(keeper.pilot.outstanding(), 100, "escrowed tokens are still outstanding to Bins");
    // Bob has no tokens left; a share he does not hold costs him nothing.
    assert!(keeper.capture(&bob, &keeper.share(1)).is_err());

    // Bob sells alice his four shares; she releases all ten for the 100 tokens and redeems the artwork.
    for n in 7..=10 {
        keeper.give_share(&bob, &alice.pubkey(), &keeper.share(n)).unwrap();
    }
    for n in 1..=10 {
        keeper.release(&alice, &keeper.share(n)).unwrap();
        assert_eq!(keeper.owner_of(&keeper.share(n)), Some(keeper.a.escrow));
    }
    assert_eq!((keeper.pilot.balance(&alice.pubkey()), keeper.escrowed()), (100, 0));
    keeper.pilot.redeem(&alice, &alice.pubkey()).unwrap();
    assert_eq!(asset_owner(&keeper.pilot.svm, &keeper.pilot.bin_asset), alice.pubkey(), "the artwork is alice's");
    assert_eq!(keeper.pilot.bin().status, BinStatus::Redeemed);
    assert_eq!(keeper.pilot.svm.get_balance(&HYBRID_FEE_WALLET).unwrap() - fee_before, 20 * PROTOCOL_FEE, "0.005 SOL a swap, to Metaplex");
    assert_eq!(keeper.pilot.svm.get_balance(&keeper.a.authority).unwrap(), keeper.pilot.svm.minimum_balance_for_rent_exemption(0), "no fee reached the keeper");
}

// --- What nobody can do ---

/// The powers MPL-Hybrid gives an escrow's authority, and Core gives a collection's, are out of everyone's reach: the
/// admin and a stranger cannot reprice, take the escrowed tokens or shares, mint outside the keeper, rename the
/// collection, or add a delegate.
#[test]
fn nobody_can_reprice_take_the_escrow_or_change_the_collection() {
    let (mut keeper, holders) = Keeper::closed(&[60, 40], Terms { k: 10, n: 10 });
    let alice = holders[0].insecure_clone();
    for n in 1..=6 {
        keeper.capture(&alice, &keeper.share(n)).unwrap();
    }
    assert_eq!(keeper.escrowed(), 60);
    let a = keeper.a;
    let mint = keeper.pilot.mint;
    let admin = keeper.pilot.admin.insecure_clone();
    let stranger = funded(&mut keeper.pilot.svm);
    let escrow_before = keeper.escrow_data();
    let share7 = keeper.share(7);

    for who in [&admin, &stranger] {
        let svm = &mut keeper.pilot.svm;
        // Reprice: one share for 50.
        let reprice = hybrid_ix(
            "update_escrow_v1",
            UpdateEscrowV1Ix { amount: Some(50), ..Default::default() },
            vec![
                AccountMeta::new(a.escrow, false),
                AccountMeta::new(who.pubkey(), true),
                AccountMeta::new(a.collection, false),
                AccountMeta::new_readonly(mint, false),
                AccountMeta::new_readonly(a.authority, false),
                AccountMeta::new_readonly(anchor_lang::system_program::ID, false),
            ],
        );
        expect_error(send(svm, &[reprice], &[who]), "InvalidCollectionAuthority");

        // Take every escrowed token into an escrow of one's own.
        let own = Pubkey::find_program_address(&[b"escrow", who.pubkey().as_ref()], &MPL_HYBRID).0;
        let init_v2 = hybrid_ix(
            "init_escrow_v2",
            NoArgs {},
            vec![AccountMeta::new(own, false), AccountMeta::new(who.pubkey(), true), AccountMeta::new_readonly(anchor_lang::system_program::ID, false)],
        );
        let take = hybrid_ix(
            "migrate_tokens_v1",
            MigrateTokensV1Ix { amount: 60 },
            vec![
                AccountMeta::new(who.pubkey(), true),
                AccountMeta::new(own, false),
                AccountMeta::new(a.escrow, false),
                AccountMeta::new(a.collection, false),
                AccountMeta::new(get_associated_token_address(&own, &mint), false),
                AccountMeta::new(get_associated_token_address(&a.escrow, &mint), false),
                AccountMeta::new_readonly(mint, false),
                AccountMeta::new_readonly(anchor_lang::system_program::ID, false),
                AccountMeta::new_readonly(spl_token::ID, false),
                AccountMeta::new_readonly(spl_associated_token_account::ID, false),
            ],
        );
        assert!(send(svm, &[init_v2, take], &[who]).is_err(), "nobody takes the escrowed tokens");

        // Mint a seventeenth share into the collection, signing as its authority.
        let extra = Keypair::new();
        let ix = CreateV1Builder::new()
            .asset(extra.pubkey())
            .collection(Some(a.collection))
            .authority(Some(who.pubkey()))
            .payer(who.pubkey())
            .owner(Some(who.pubkey()))
            .name("Test Art share 11 of 10".into())
            .uri("https://arweave.net/share".into())
            .instruction();
        assert!(send(svm, &[ix], &[who, &extra]).is_err(), "nobody mints into the collection");

        // Rename the collection, take its authority, or add a delegate.
        let rename = UpdateCollectionV1Builder::new()
            .collection(a.collection)
            .payer(who.pubkey())
            .authority(Some(who.pubkey()))
            .new_name("Mine".into())
            .new_update_authority(Some(who.pubkey()))
            .instruction();
        assert!(send(svm, &[rename], &[who]).is_err(), "nobody renames it or takes it");
        let delegate = AddCollectionPluginV1Builder::new()
            .collection(a.collection)
            .payer(who.pubkey())
            .authority(Some(who.pubkey()))
            .plugin(Plugin::UpdateDelegate(UpdateDelegate { additional_delegates: vec![] }))
            .instruction();
        assert!(send(svm, &[delegate], &[who]).is_err(), "nobody adds a delegate");

        // Change a share's attributes.
        let relabel = UpdatePluginV1Builder::new()
            .asset(share7)
            .collection(Some(a.collection))
            .payer(who.pubkey())
            .authority(Some(who.pubkey()))
            .plugin(Plugin::Attributes(Attributes { attribute_list: vec![] }))
            .instruction();
        assert!(send(svm, &[relabel], &[who]).is_err(), "nobody changes a share's attributes");
    }
    // Passing the keeper's PDA as MPL-Hybrid's authority makes it demand that PDA's signature, which nobody has.
    let bob = holders[1].insecure_clone();
    let ix = hybrid_ix("capture_v1", NoArgs {}, keeper.swap_accounts(&bob.pubkey(), &keeper.share(7), &a.authority));
    assert!(send(&mut keeper.pilot.svm, &[ix], &[&bob]).is_err());

    assert_eq!(keeper.escrow_data(), escrow_before, "the escrow's terms are unchanged");
    assert_eq!(keeper.escrowed(), 60);
    for n in 1..=6 {
        keeper.release(&alice, &keeper.share(n)).unwrap();
    }
    assert_eq!(keeper.pilot.balance(&alice.pubkey()), 60, "alice's shares still release for what she paid");
}

// --- The invariant, fuzzed ---

/// A small deterministic generator, so a failing sequence can be replayed from its seed.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

/// Random captures, releases, share sales, token transfers, burns of a share, and tokens sent straight to the escrow,
/// by several holders. After every step: the escrow holds exactly k for each share outside it, plus what was sent to
/// it directly; the Bin's outstanding supply is unchanged; and every share outside the escrow still releases for k.
#[test]
fn the_escrow_always_holds_k_for_each_share_outside_it() {
    for seed in [0x5eed_0001u64, 0xb1b1_b1b1, 0x0dd5_eed5] {
        let (mut keeper, holders) = Keeper::closed(&[50, 30, 20, 7], Terms { k: 5, n: 20 });
        let mut rng = Rng(seed);
        let k = keeper.k;
        let n = keeper.n;
        let outstanding = keeper.pilot.outstanding();
        let mut sent_directly = 0u64;
        let mut burned = 0u64;
        let (mut swaps, mut refused) = (0, 0);
        for step in 0..400 {
            let who = &holders[rng.below(holders.len())];
            let other = &holders[rng.below(holders.len())];
            let action = rng.below(40);
            // Mostly a share the action can work on (one in the escrow to capture, one of the holder's own otherwise);
            // one time in five any share, which is how an attacker would try.
            let fits = |m: u16| match action {
                0..=15 => keeper.owner_of(&keeper.share(m)) == Some(keeper.a.escrow),
                _ => keeper.owner_of(&keeper.share(m)) == Some(who.pubkey()),
            };
            let candidates: Vec<u16> = (1..=n).filter(|&m| fits(m)).collect();
            let number = if candidates.is_empty() || rng.below(5) == 0 { 1 + rng.below(n as usize) as u16 } else { candidates[rng.below(candidates.len())] };
            let share = keeper.share(number);
            let held_by = keeper.owner_of(&share);
            let ok = match action {
                0..=15 => keeper.capture(who, &share).is_ok(),
                16..=29 => keeper.release(who, &share).is_ok(),
                30..=33 => held_by == Some(who.pubkey()) && keeper.give_share(who, &other.pubkey(), &share).is_ok(),
                34..=36 => {
                    let amount = 1 + rng.below(3) as u64;
                    if keeper.pilot.balance(&who.pubkey()) >= amount {
                        keeper.pilot.give(who, &other.pubkey(), amount);
                        true
                    } else {
                        false
                    }
                }
                37..=38 => {
                    // Tokens sent to the escrow outside a swap stay there, stranded like tokens sent to a dead address.
                    if keeper.pilot.balance(&who.pubkey()) >= 1 {
                        keeper.pilot.give(who, &keeper.a.escrow, 1);
                        sent_directly += 1;
                        true
                    } else {
                        false
                    }
                }
                _ => {
                    // A holder burns a share: its k tokens are stranded in the escrow (the app warns first, §19.3).
                    let burn = BurnV1Builder::new().asset(share).collection(Some(keeper.a.collection)).payer(who.pubkey()).instruction();
                    let ok = held_by == Some(who.pubkey()) && send(&mut keeper.pilot.svm, &[burn], &[who]).is_ok();
                    burned += ok as u64;
                    ok
                }
            };
            if ok { swaps += 1 } else { refused += 1 }

            let outside = (1..=n).filter(|&m| keeper.owner_of(&keeper.share(m)) != Some(keeper.a.escrow)).count() as u64;
            assert_eq!(keeper.escrowed(), k * outside + sent_directly, "seed {seed:#x}, step {step}");
            assert_eq!(keeper.pilot.outstanding(), outstanding, "seed {seed:#x}, step {step}: swaps neither mint nor burn tokens");
            assert_eq!(&keeper.escrow_data()[160..184], &[&k.to_le_bytes()[..], &[0u8; 16][..]].concat()[..], "the terms never change");
        }
        // Every share still held outside releases for k, leaving exactly the stranded tokens.
        for m in 1..=n {
            let share = keeper.share(m);
            if let Some(owner) = keeper.owner_of(&share).filter(|o| *o != keeper.a.escrow) {
                let holder = holders.iter().find(|h| h.pubkey() == owner).unwrap();
                let before = keeper.pilot.balance(&owner);
                keeper.release(holder, &share).unwrap();
                assert_eq!(keeper.pilot.balance(&owner) - before, k);
            }
        }
        assert_eq!(keeper.escrowed(), k * burned + sent_directly, "seed {seed:#x}: only burned shares' and sent tokens stay");
        println!("seed {seed:#x}: {swaps} actions went through, {refused} were refused, {burned} shares burned, {sent_directly} tokens sent directly");
    }
}

// --- The accepted holdout ---

/// The accepted half of the holdout case (D2; Grok review, S1): a holder can lock their own share for good with a freeze
/// nobody can lift, as they could burn it. It strands that share's k tokens and touches nothing else. A share that stopped
/// this with Core's AddBlocker could not be listed without escrow (docs/FRACTION-KEEPER.md, Limits).
#[test]
fn a_holder_can_lock_only_their_own_share_for_good() {
    let (mut keeper, holders) = Keeper::closed(&[100], Terms { k: 10, n: 4 });
    let alice = holders[0].insecure_clone();
    let bob = funded(&mut keeper.pilot.svm);
    let (locked, sold) = (keeper.share(1), keeper.share(2));
    keeper.capture(&alice, &locked).unwrap();
    keeper.capture(&alice, &sold).unwrap();
    let collection = keeper.a.collection;
    let freeze = |who: &Pubkey, share: &Pubkey, frozen: bool, authority: PluginAuthority| {
        AddPluginV1Builder::new()
            .asset(*share)
            .collection(Some(collection))
            .payer(*who)
            .authority(Some(*who))
            .plugin(Plugin::FreezeDelegate(FreezeDelegate { frozen }))
            .init_authority(authority)
            .instruction()
    };
    let stranger = send(&mut keeper.pilot.svm, &[freeze(&bob.pubkey(), &locked, true, PluginAuthority::None)], &[&bob]);
    assert!(stranger.is_err(), "only the holder can");

    // Locked: it cannot be returned, sold or burned, and the freeze cannot be lifted. Its tokens stay in the escrow.
    send(&mut keeper.pilot.svm, &[freeze(&alice.pubkey(), &locked, true, PluginAuthority::None)], &[&alice]).unwrap();
    let escrowed = keeper.escrowed();
    assert!(keeper.release(&alice, &locked).is_err());
    assert!(keeper.give_share(&alice, &bob.pubkey(), &locked).is_err());
    let unfreeze = UpdatePluginV1Builder::new()
        .asset(locked)
        .collection(Some(collection))
        .payer(alice.pubkey())
        .authority(Some(alice.pubkey()))
        .plugin(Plugin::FreezeDelegate(FreezeDelegate { frozen: false }))
        .instruction();
    assert!(send(&mut keeper.pilot.svm, &[unfreeze], &[&alice]).is_err());
    assert_eq!(keeper.escrowed(), escrowed);

    // A share sold on is the buyer's: the seller's freeze role ends with the sale, and the share still returns its tokens.
    let role = PluginAuthority::Address { address: alice.pubkey() };
    send(&mut keeper.pilot.svm, &[freeze(&alice.pubkey(), &sold, false, role)], &[&alice]).unwrap();
    keeper.give_share(&alice, &bob.pubkey(), &sold).unwrap();
    let sellers_freeze = UpdatePluginV1Builder::new()
        .asset(sold)
        .collection(Some(collection))
        .payer(alice.pubkey())
        .authority(Some(alice.pubkey()))
        .plugin(Plugin::FreezeDelegate(FreezeDelegate { frozen: true }))
        .instruction();
    assert!(send(&mut keeper.pilot.svm, &[sellers_freeze], &[&alice]).is_err());
    keeper.release(&bob, &sold).unwrap();
    assert_eq!(keeper.escrowed(), escrowed - 10);
}

// --- Costs ---

#[test]
fn measured_costs() {
    let mut pilot = Pilot::activated(1000);
    load(&mut pilot);
    let admin = pilot.admin.insecure_clone();
    let before = pilot.svm.get_balance(&admin.pubkey()).unwrap();
    let ix = setup_ix(&pilot, &admin.pubkey(), &pilot.mint, &Terms { k: 10, n: MAX_FRACTIONS }, &"A".repeat(32));
    let setup_cu = send(&mut pilot.svm, &[ix], &[&admin]).unwrap();
    let setup_cost = before - pilot.svm.get_balance(&admin.pubkey()).unwrap();
    let mut keeper = Keeper { a: Addresses::for_bin(&pilot.p.bin), pilot, k: 10, n: MAX_FRACTIONS };

    let payer = funded(&mut keeper.pilot.svm);
    let bin = keeper.pilot.p.bin;
    let mut batch_cu = 0;
    for count in [1u16, MINT_BATCH, 6] {
        let first = keeper.state().minted + 1;
        let ix = mint_ix(&bin, &payer.pubkey(), first..first + count);
        let limit = ComputeBudgetInstruction::set_compute_unit_limit(1_400_000);
        let size = tx_size(&keeper.pilot.svm, &[limit.clone(), ix.clone()], &[&payer]);
        let cu = send(&mut keeper.pilot.svm, &[limit, ix], &[&payer]).unwrap();
        if count == MINT_BATCH {
            batch_cu = cu;
        }
        println!("mint_fractions({count}): {cu} CU, {size}-byte transaction");
    }
    // Each share's address is found by trying bumps, 1,500 CU a try, so the cost depends on the Bin's address, random
    // here: 163,321 to over 180,000 CU across 53 runs of the verifiable build. The app gives a batch 300,000
    // (`MINT_BATCH_UNITS`, src/bins/fractions.ts).
    assert!(batch_cu < 200_000, "a batch of {MINT_BATCH} fits the app's 300,000 CU with a wide margin: {batch_cu}");
    keeper.mint_all();
    // What a share's account holds: its rent and Core's 0.0015 SOL fee, both paid by whoever mints it.
    let per_share = keeper.pilot.svm.get_balance(&keeper.share(MAX_FRACTIONS)).unwrap();
    println!(
        "setup: {setup_cu} CU, {setup_cost} lamports (collection, escrow, fee account, keeper state, network fee); \
         a share: {per_share} lamports, plus a network fee per batch of {MINT_BATCH}"
    );
}
