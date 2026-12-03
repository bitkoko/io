//! Spike: can Metaplex MPL-Hybrid (MPL-404) turn a Bin's redemption tokens into n "fraction" Core NFTs
//! and back, with no change to Bins? Runs the real MPL-Hybrid program as dumped from mainnet
//! (`scripts/fetch-fixtures.sh`, pinned), against real Bin tokens from a closed campaign.
//! Instructions are encoded by hand from the program's source (github.com/metaplex-foundation/mpl-hybrid),
//! so no MPL-Hybrid code or client package is used. Plan: docs/PROTOCOL-PLAN.md §19.
//!
//! Findings it records:
//! - capture (tokens -> fraction NFT) and release (fraction NFT -> tokens) work with a Bin's zero-decimal,
//!   fixed-supply token; the holder picks which fraction; each swap costs 0.005 SOL in protocol fee;
//! - a holder who gathers every fraction releases them all and redeems the Bin, unchanged;
//! - the escrow's authority key can reprice fractions while it is the collection's update authority, and
//!   can move every escrowed token out with `migrate_tokens_v1` even after the collection is sealed.
//!   So Bitkoko may use MPL-Hybrid for a Bin only with an escrow authority no person holds (§19).

mod common;
use anchor_lang::prelude::{borsh, AccountMeta};
use anchor_lang::AnchorSerialize;
use common::*;
use mpl_core::accounts::BaseCollectionV1;
use mpl_core::instructions::{CreateCollectionV1Builder, CreateV1Builder, TransferV1Builder, UpdateCollectionV1Builder};
use solana_sha256_hasher::hashv;

const MPL_HYBRID: Pubkey = anchor_lang::pubkey!("MPL4o4wMzndgh8T1NVDxELQCj5UQfYTYEkabX3wNKtb");
const HYBRID_SO: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/mpl_hybrid.so");
/// MPL-Hybrid's `FEE_WALLET_V1` and `SLOT_HASHES` constants (src/constants.rs).
const HYBRID_FEE_WALLET: Pubkey = anchor_lang::pubkey!("GjF4LqmEhV33riVyAwHwiEeAHx4XXFn2yMY3fmMigoP3");
const SLOT_HASHES: Pubkey = anchor_lang::pubkey!("SysvarS1otHashes111111111111111111111111111");
/// `PROTOCOL_FEE` in src/constants.rs: 0.005 SOL on every capture and release.
const PROTOCOL_FEE: u64 = 5_000_000;
/// `Path::NoRerollMetadata` is bit 0: fractions keep their own name and URI as they move.
const PATH_NO_REROLL: u16 = 1;

const FRACTIONS: u64 = 10;
const TOKENS_PER_FRACTION: u64 = 10;

fn discriminator(name: &str) -> Vec<u8> {
    hashv(&[format!("global:{name}").as_bytes()]).to_bytes()[..8].to_vec()
}

fn hybrid_ix(name: &str, args: impl AnchorSerialize, accounts: Vec<AccountMeta>) -> Instruction {
    let mut data = discriminator(name);
    args.serialize(&mut data).unwrap();
    Instruction { program_id: MPL_HYBRID, accounts, data }
}

#[derive(AnchorSerialize)]
struct InitEscrowV1Ix {
    name: String,
    uri: String,
    max: u64,
    min: u64,
    amount: u64,
    fee_amount: u64,
    sol_fee_amount: u64,
    path: u16,
}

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

#[derive(AnchorSerialize)]
struct NoArgs {}

/// A Bin whose campaign closed with 100 tokens held (alice 60, bob 40), plus a fraction collection
/// of 10 Core NFTs held by an MPL-Hybrid escrow that swaps each for 10 of the Bin's tokens.
struct Fractions {
    pilot: Pilot,
    /// The escrow and collection authority. A key someone holds: the risk this spike records.
    authority: Keypair,
    collection: Pubkey,
    escrow: Pubkey,
    shares: Vec<Pubkey>,
    alice: Keypair,
    bob: Keypair,
}

impl Fractions {
    fn new() -> Self {
        let mut pilot = Pilot::activated(100);
        pilot.svm.add_program_from_file(MPL_HYBRID, HYBRID_SO).expect("run scripts/fetch-fixtures.sh first");
        let (alice, bob) = (pilot.user(), pilot.user());
        let junk_a = pilot.permitted_junk(&alice.pubkey(), 60);
        let junk_b = pilot.permitted_junk(&bob.pubkey(), 40);
        pilot.retire(&alice, &junk_a).unwrap();
        pilot.retire(&bob, &junk_b).unwrap();
        pilot.close_by_admin().unwrap();
        assert_eq!((pilot.bin().cost, pilot.outstanding()), (100, 100), "a closed Bin with 100 tokens outstanding");

        let authority = funded(&mut pilot.svm);
        let collection = Keypair::new();
        let create_collection = CreateCollectionV1Builder::new()
            .collection(collection.pubkey())
            .payer(authority.pubkey())
            .name("Bin fractions".to_string())
            .uri("https://example.invalid/fractions/collection.json".to_string())
            .instruction();
        send(&mut pilot.svm, &[create_collection], &[&authority, &collection]).unwrap();
        let collection = collection.pubkey();
        let escrow = Pubkey::find_program_address(&[b"escrow", collection.as_ref()], &MPL_HYBRID).0;

        // The fractions are minted up front into the escrow: MPL-Hybrid swaps existing NFTs, it mints none.
        let mut shares = vec![];
        for k in 1..=FRACTIONS {
            let share = Keypair::new();
            let ix = CreateV1Builder::new()
                .asset(share.pubkey())
                .collection(Some(collection))
                .authority(Some(authority.pubkey()))
                .payer(authority.pubkey())
                .owner(Some(escrow))
                .name(format!("Bin share {k} of {FRACTIONS}"))
                .uri(format!("https://example.invalid/fractions/{k}.json"))
                .instruction();
            send(&mut pilot.svm, &[ix], &[&authority, &share]).unwrap();
            shares.push(share.pubkey());
        }

        let fee_location = authority.pubkey();
        let init = hybrid_ix(
            "init_escrow_v1",
            InitEscrowV1Ix {
                name: "Bin share".to_string(),
                uri: "https://example.invalid/fractions/".to_string(),
                max: FRACTIONS,
                min: 0,
                amount: TOKENS_PER_FRACTION,
                fee_amount: 0,
                sol_fee_amount: 0,
                path: PATH_NO_REROLL,
            },
            vec![
                AccountMeta::new(escrow, false),
                AccountMeta::new(authority.pubkey(), true),
                AccountMeta::new_readonly(collection, false),
                AccountMeta::new_readonly(pilot.mint, false),
                AccountMeta::new_readonly(fee_location, false),
                AccountMeta::new(get_associated_token_address(&fee_location, &pilot.mint), false),
                AccountMeta::new_readonly(anchor_lang::system_program::ID, false),
                AccountMeta::new_readonly(spl_token::ID, false),
                AccountMeta::new_readonly(spl_associated_token_account::ID, false),
            ],
        );
        send(&mut pilot.svm, &[init], &[&authority]).unwrap();
        Fractions { pilot, authority, collection, escrow, shares, alice, bob }
    }

    /// Accounts shared by `capture_v1` and `release_v1` (ReleaseV1Ctx / CaptureV1Ctx, same order).
    /// `authority` is only checked when metadata is rerolled, which this escrow never does, so the
    /// escrow's own address is passed and nobody else signs.
    fn swap_accounts(&self, holder: &Pubkey, share: &Pubkey) -> Vec<AccountMeta> {
        let mint = self.pilot.mint;
        let fee_location = self.authority.pubkey();
        vec![
            AccountMeta::new(*holder, true),
            AccountMeta::new(self.escrow, false),
            AccountMeta::new(self.escrow, false),
            AccountMeta::new(*share, false),
            AccountMeta::new(self.collection, false),
            AccountMeta::new(get_associated_token_address(holder, &mint), false),
            AccountMeta::new(get_associated_token_address(&self.escrow, &mint), false),
            AccountMeta::new_readonly(mint, false),
            AccountMeta::new(get_associated_token_address(&fee_location, &mint), false),
            AccountMeta::new(HYBRID_FEE_WALLET, false),
            AccountMeta::new(fee_location, false),
            AccountMeta::new_readonly(SLOT_HASHES, false),
            AccountMeta::new_readonly(mpl_core::ID, false),
            AccountMeta::new_readonly(anchor_lang::system_program::ID, false),
            AccountMeta::new_readonly(spl_token::ID, false),
            AccountMeta::new_readonly(spl_associated_token_account::ID, false),
        ]
    }

    /// Tokens -> the named fraction NFT.
    fn capture(&mut self, holder: &Keypair, share: &Pubkey) -> Result<u64, String> {
        let ix = hybrid_ix("capture_v1", NoArgs {}, self.swap_accounts(&holder.pubkey(), share));
        send(&mut self.pilot.svm, &[ix], &[holder])
    }

    /// The fraction NFT -> tokens.
    fn release(&mut self, holder: &Keypair, share: &Pubkey) -> Result<u64, String> {
        let ix = hybrid_ix("release_v1", NoArgs {}, self.swap_accounts(&holder.pubkey(), share));
        send(&mut self.pilot.svm, &[ix], &[holder])
    }

    fn escrowed(&self) -> u64 {
        self.pilot.balance(&self.escrow)
    }

    fn give_share(&mut self, from: &Keypair, to: &Pubkey, share: &Pubkey) {
        let ix = TransferV1Builder::new()
            .asset(*share)
            .collection(Some(self.collection))
            .payer(from.pubkey())
            .new_owner(*to)
            .instruction();
        send(&mut self.pilot.svm, &[ix], &[from]).unwrap();
    }

    /// Alice takes shares 1-6 for her 60 tokens and bob shares 7-10 for his 40.
    fn split_between_alice_and_bob(&mut self) {
        let (alice, bob) = (self.alice.insecure_clone(), self.bob.insecure_clone());
        for share in self.shares.clone()[..6].iter() {
            self.capture(&alice, share).unwrap();
        }
        for share in self.shares.clone()[6..].iter() {
            self.capture(&bob, share).unwrap();
        }
    }

    fn update_escrow(&mut self, signer: &Keypair, args: UpdateEscrowV1Ix) -> Result<u64, String> {
        let ix = hybrid_ix(
            "update_escrow_v1",
            args,
            vec![
                AccountMeta::new(self.escrow, false),
                AccountMeta::new(signer.pubkey(), true),
                AccountMeta::new(self.collection, false),
                AccountMeta::new_readonly(self.pilot.mint, false),
                AccountMeta::new_readonly(self.authority.pubkey(), false),
                AccountMeta::new_readonly(anchor_lang::system_program::ID, false),
            ],
        );
        send(&mut self.pilot.svm, &[ix], &[signer])
    }
}

/// Tokens become fraction NFTs and back at a fixed 10:1, the holder picks the fraction, and whoever
/// gathers every fraction releases them and redeems the Bin through the unchanged Bins program.
#[test]
fn fractions_swap_and_reassemble_into_a_redemption() {
    let mut f = Fractions::new();
    let (alice, bob) = (f.alice.insecure_clone(), f.bob.insecure_clone());

    let fee_wallet_before = f.pilot.svm.get_balance(&HYBRID_FEE_WALLET).unwrap_or(0);
    let alice_sol_before = f.pilot.svm.get_balance(&alice.pubkey()).unwrap();
    let cu_capture = f.capture(&alice, &f.shares[0].clone()).unwrap();
    let alice_sol_after = f.pilot.svm.get_balance(&alice.pubkey()).unwrap();
    assert_eq!(asset_owner(&f.pilot.svm, &f.shares[0]), alice.pubkey(), "alice holds the fraction she named");
    assert_eq!((f.pilot.balance(&alice.pubkey()), f.escrowed()), (50, 10), "10 tokens moved into the escrow");
    assert_eq!(f.pilot.svm.get_balance(&HYBRID_FEE_WALLET).unwrap() - fee_wallet_before, PROTOCOL_FEE);

    // A fraction the escrow does not hold cannot be captured: the Core transfer fails, and with it the
    // whole swap. (capture_v1 discards that transfer's result; the runtime still aborts on a failed call.)
    let bob_tokens = f.pilot.balance(&bob.pubkey());
    assert!(f.capture(&bob, &f.shares[0].clone()).is_err(), "alice's fraction is not for sale through the escrow");
    assert_eq!(f.pilot.balance(&bob.pubkey()), bob_tokens, "bob paid nothing");

    for share in f.shares.clone()[1..6].iter() {
        f.capture(&alice, share).unwrap();
    }
    for share in f.shares.clone()[6..].iter() {
        f.capture(&bob, share).unwrap();
    }
    assert_eq!((f.pilot.balance(&alice.pubkey()), f.pilot.balance(&bob.pubkey()), f.escrowed()), (0, 0, 100));
    assert_eq!(f.pilot.outstanding(), 100, "escrowed tokens are still outstanding to Bins");

    // Nobody holds the tokens now, so nobody can redeem.
    assert!(f.pilot.redeem(&alice, &alice.pubkey()).is_err(), "the tokens are in the escrow");

    // Bob sells alice his four fractions (a marketplace sale, here a plain Core transfer).
    for share in f.shares.clone()[6..].iter() {
        f.give_share(&bob, &alice.pubkey(), share);
    }
    // Alice releases all ten for the 100 tokens, then redeems the Bin.
    let mut cu_release = 0;
    for share in f.shares.clone().iter() {
        cu_release = f.release(&alice, share).unwrap();
        assert_eq!(asset_owner(&f.pilot.svm, share), f.escrow, "the fraction goes back to the escrow");
    }
    assert_eq!((f.pilot.balance(&alice.pubkey()), f.escrowed()), (100, 0));
    f.pilot.redeem(&alice, &alice.pubkey()).unwrap();
    assert_eq!(asset_owner(&f.pilot.svm, &f.pilot.bin_asset), alice.pubkey(), "the artwork is alice's");
    assert_eq!(f.pilot.bin().status, BinStatus::Redeemed);
    assert_eq!(f.pilot.supply(), 0);

    let swaps = 1 + 9 + FRACTIONS;
    assert_eq!(f.pilot.svm.get_balance(&HYBRID_FEE_WALLET).unwrap() - fee_wallet_before, swaps * PROTOCOL_FEE);
    println!(
        "capture_v1: {cu_capture} CU; release_v1: {cu_release} CU; holder's first capture cost {} lamports \
         (0.005 SOL protocol fee, the escrow's token account rent, the network fee)",
        alice_sol_before - alice_sol_after
    );
}

/// The escrow authority's powers over escrowed Bin tokens, none of which Bitkoko can accept for a Bin.
#[test]
fn escrow_authority_can_reprice_then_take_escrowed_tokens_after_sealing() {
    let mut f = Fractions::new();
    f.split_between_alice_and_bob();
    assert_eq!(f.escrowed(), 100);
    let (authority, bob) = (f.authority.insecure_clone(), f.bob.insecure_clone());

    // 1. While it is the collection's update authority, it can reprice: one fraction now releases 50.
    f.update_escrow(&authority, UpdateEscrowV1Ix { amount: Some(50), ..Default::default() }).unwrap();
    f.release(&bob, &f.shares[6].clone()).unwrap();
    assert_eq!(f.pilot.balance(&bob.pubkey()), 50, "bob paid 10 for that fraction and got 50 back");
    assert_eq!(f.escrowed(), 50, "nine fractions are left backed by 50 tokens");

    // 2. Sealing the collection (update authority to a key nobody holds) ends repricing...
    let nobody = Pubkey::new_unique();
    let seal = UpdateCollectionV1Builder::new()
        .collection(f.collection)
        .payer(authority.pubkey())
        .authority(Some(authority.pubkey()))
        .new_update_authority(Some(nobody))
        .instruction();
    send(&mut f.pilot.svm, &[seal], &[&authority]).unwrap();
    let sealed = BaseCollectionV1::from_bytes(&f.pilot.svm.get_account(&f.collection).unwrap().data).unwrap();
    assert_eq!(sealed.update_authority, nobody);
    expect_error(
        f.update_escrow(&authority, UpdateEscrowV1Ix { amount: Some(10), ..Default::default() }),
        "InvalidCollectionAuthority",
    );

    // 3. ...but not the escrow's own record of its authority, which `migrate_tokens_v1` checks.
    let escrow_data = f.pilot.svm.get_account(&f.escrow).unwrap().data;
    assert_eq!(&escrow_data[40..72], authority.pubkey().as_ref(), "EscrowV1.authority is still the old key");
    let escrow_v2 = Pubkey::find_program_address(&[b"escrow", authority.pubkey().as_ref()], &MPL_HYBRID).0;
    let init_v2 = hybrid_ix(
        "init_escrow_v2",
        NoArgs {},
        vec![
            AccountMeta::new(escrow_v2, false),
            AccountMeta::new(authority.pubkey(), true),
            AccountMeta::new_readonly(anchor_lang::system_program::ID, false),
        ],
    );
    let mint = f.pilot.mint;
    let take = hybrid_ix(
        "migrate_tokens_v1",
        MigrateTokensV1Ix { amount: f.escrowed() },
        vec![
            AccountMeta::new(authority.pubkey(), true),
            AccountMeta::new(escrow_v2, false),
            AccountMeta::new(f.escrow, false),
            AccountMeta::new(f.collection, false),
            AccountMeta::new(get_associated_token_address(&escrow_v2, &mint), false),
            AccountMeta::new(get_associated_token_address(&f.escrow, &mint), false),
            AccountMeta::new_readonly(mint, false),
            AccountMeta::new_readonly(anchor_lang::system_program::ID, false),
            AccountMeta::new_readonly(spl_token::ID, false),
            AccountMeta::new_readonly(spl_associated_token_account::ID, false),
        ],
    );
    send(&mut f.pilot.svm, &[init_v2, take], &[&authority]).unwrap();
    assert_eq!(f.escrowed(), 0, "every escrowed token left the fraction escrow");
    assert_eq!(f.pilot.balance(&escrow_v2), 50, "into an escrow keyed to the authority");

    // Alice's six fractions are now backed by nothing, and the Bin can never be redeemed.
    let alice = f.alice.insecure_clone();
    assert!(f.release(&alice, &f.shares[0].clone()).is_err(), "release has nothing to pay with");
    assert_eq!(f.pilot.outstanding(), 100);
}

/// Measured costs for the plan's table: a fraction or a single Core NFT, and Core Candy Machine rent.
#[test]
fn measured_costs() {
    let f = Fractions::new();
    let svm = &f.pilot.svm;
    let lamports = |address: &Pubkey| svm.get_account(address).unwrap().lamports;
    let size = |address: &Pubkey| svm.get_account(address).unwrap().data.len();
    let share = f.shares[0];
    println!(
        "fraction NFT (in a collection, {}-byte account): {} lamports, of which the 0.0015 SOL Core fee {} and rent {}",
        size(&share),
        lamports(&share),
        1_500_000,
        svm.minimum_balance_for_rent_exemption(size(&share))
    );
    println!("Core collection: {} lamports; MPL-Hybrid escrow: {} lamports", lamports(&f.collection), lamports(&f.escrow));

    // A typical single mint: a 32-byte name and a 63-byte Arweave URI, in a collection, no plugins.
    // (The fraction collection stands in for a creator's own; its authority signs, as a creator would.)
    let mut svm = f.pilot.svm;
    let creator = funded(&mut svm);
    let asset = Keypair::new();
    let ix = CreateV1Builder::new()
        .asset(asset.pubkey())
        .collection(Some(f.collection))
        .authority(Some(f.authority.pubkey()))
        .payer(creator.pubkey())
        .owner(Some(creator.pubkey()))
        .name("A".repeat(32))
        .uri(format!("https://arweave.net/{}", "x".repeat(43)))
        .instruction();
    send(&mut svm, &[ix], &[&creator, &asset, &f.authority]).unwrap();
    let account = svm.get_account(&asset.pubkey()).unwrap();
    println!("single Core NFT, 32-byte name and Arweave URI: {} bytes, {} lamports", account.data.len(), account.lamports);

    // Core Candy Machine: account size from get_space_for_candy (candy_machine_data.rs), HIDDEN_SECTION = 652.
    let candy = |items: usize, line: usize| 652 + 4 + items * line + (items / 8 + 1) + items * 4;
    for (label, line) in [("hidden settings", None), ("prefix name+uri, 13 bytes/item", Some(13)), ("Arweave ID per item, 47 bytes/item", Some(47)), ("full lines, 232 bytes/item", Some(232))] {
        let bytes = line.map_or(652, |l| candy(10_000, l));
        println!("Core Candy Machine, 10,000 items, {label}: {bytes} bytes, {} lamports rent (returned on delete)", svm.minimum_balance_for_rent_exemption(bytes));
    }
}
