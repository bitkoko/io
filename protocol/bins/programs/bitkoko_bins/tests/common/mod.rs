//! Shared LiteSVM fixture for the Bins tests. Programs run as real SBF: the built
//! `bitkoko_bins.so`, and Metaplex Core, Token Metadata and Token Auth Rules as dumped from
//! mainnet (`scripts/fetch-fixtures.sh`).
// Each test file uses a different subset of these helpers and re-exports.
#![allow(dead_code, unused_imports)]

pub use anchor_lang::prelude::{Clock, Pubkey};
pub use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::{system_program, AccountDeserialize, InstructionData, ToAccountMetas};
pub use anchor_spl::associated_token::{get_associated_token_address, spl_associated_token_account};
pub use anchor_spl::token::{spl_token, Mint, TokenAccount};
pub use bitkoko_bins::accounts;
use bitkoko_bins::instruction;
pub use bitkoko_bins::state::{
    Bin, BinStatus, Campaign, CampaignStatus, Config, Permit, RedemptionReceipt, RetirementReceipt,
    TokenPermit,
};
pub use bitkoko_bins::{HISTORY_DOMAIN, METHOD_CORE_BURN, METHOD_SPL_BURN, METHOD_TOKEN_METADATA_BURN, SEED_PREFIX};
use mpl_core::accounts::BaseAssetV1;
use mpl_core::instructions::{CreateCollectionV1Builder, CreateV1Builder};
use mpl_core::types::{Attributes, Plugin, PluginAuthorityPair};
pub use mpl_token_metadata::accounts::{EditionMarker, MasterEdition, Metadata, TokenRecord};
use mpl_token_metadata::instructions::{
    CreateV1Builder as TmCreateV1Builder, MintV1Builder as TmMintV1Builder, PrintV1Builder,
    VerifyCollectionV1Builder,
};
pub use mpl_token_metadata::types::{Collection, CollectionDetails, PrintSupply, TokenStandard};
use solana_compute_budget_interface::ComputeBudgetInstruction;
pub use solana_keypair::Keypair;
use solana_sha256_hasher::hashv;
pub use solana_signer::Signer;
use solana_transaction::Transaction;

mod svm;
pub use svm::LiteSVM;

const PROGRAM_SO: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/bitkoko_bins.so");
const CORE_SO: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/mpl_core.so");
const TOKEN_METADATA_SO: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/mpl_token_metadata.so");
const TOKEN_AUTH_RULES_SO: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/mpl_token_auth_rules.so");
const MAINNET_ACCOUNTS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/mainnet-accounts");
/// Metaplex's Token Auth Rules program, which checks pNFT operations against a rule set.
pub const TOKEN_AUTH_RULES: Pubkey = anchor_lang::pubkey!("auth9SigNpDKz4sJJ1DfCTuZrZNSAgh9sFD3rboVmgg");
const MINT_LEN: usize = 82;
pub const HOUR: i64 = 3_600;
pub const DAY: i64 = 86_400;
/// The largest serialized transaction Solana accepts.
pub const PACKET_DATA_SIZE: usize = 1_232;

pub fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &bitkoko_bins::ID).0
}

pub struct Pdas {
    pub config: Pubkey,
    pub bin: Pubkey,
    pub campaign: Pubkey,
}

impl Pdas {
    pub fn for_asset(asset: &Pubkey) -> Self {
        let bin = pda(&[SEED_PREFIX, b"bin", asset.as_ref()]);
        Pdas {
            config: pda(&[SEED_PREFIX, b"config"]),
            bin,
            campaign: pda(&[SEED_PREFIX, b"campaign", bin.as_ref()]),
        }
    }

    pub fn reserve(&self, mint: &Pubkey) -> Pubkey {
        get_associated_token_address(&self.campaign, mint)
    }

    /// The first permit for `source`, revision 0.
    pub fn permit(&self, source: &Pubkey) -> Pubkey {
        self.permit_at(source, 0)
    }

    pub fn permit_at(&self, source: &Pubkey, revision: u32) -> Pubkey {
        pda(&[SEED_PREFIX, b"permit", self.campaign.as_ref(), source.as_ref(), &revision.to_le_bytes()])
    }

    pub fn redemption(&self) -> Pubkey {
        pda(&[SEED_PREFIX, b"redemption", self.bin.as_ref()])
    }
}

pub fn receipt_address(source: &Pubkey) -> Pubkey {
    pda(&[SEED_PREFIX, b"receipt", source.as_ref()])
}

impl Pdas {
    /// The first token permit for `owner` and `mint`, revision 0.
    pub fn token_permit(&self, mint: &Pubkey, owner: &Pubkey) -> Pubkey {
        self.token_permit_at(mint, owner, 0)
    }

    pub fn token_permit_at(&self, mint: &Pubkey, owner: &Pubkey, revision: u32) -> Pubkey {
        pda(&[SEED_PREFIX, b"token-permit", self.campaign.as_ref(), mint.as_ref(), owner.as_ref(), &revision.to_le_bytes()])
    }
}

pub fn token_receipt_address(token_permit: &Pubkey) -> Pubkey {
    pda(&[SEED_PREFIX, b"token-receipt", token_permit.as_ref()])
}

// ---------------------------------------------------------------------------------------------
// Chain plumbing
// ---------------------------------------------------------------------------------------------

/// The upgradeable BPF loader, which owns every deployed program and its program data account.
pub const UPGRADEABLE_LOADER: Pubkey = anchor_lang::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");
/// `UpgradeableLoaderState::ProgramData`'s header: tag, slot, optional authority.
const PROGRAM_DATA_HEADER: usize = 4 + 8 + 1 + 32;

/// The program data account of a program deployed with the upgradeable loader.
pub fn program_data_address(program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[program.as_ref()], &UPGRADEABLE_LOADER).0
}

fn program_data_header(authority: Option<&Pubkey>) -> Vec<u8> {
    let mut header = 3u32.to_le_bytes().to_vec();
    header.extend_from_slice(&0u64.to_le_bytes());
    match authority {
        Some(key) => {
            header.push(1);
            header.extend_from_slice(key.as_ref());
        }
        None => header.push(0),
    }
    header.resize(PROGRAM_DATA_HEADER, 0);
    header
}

/// Deploys `elf` at `program` the way a cluster does, with the upgradeable loader: a program
/// account pointing at a program data account that records the upgrade authority.
pub fn deploy_upgradeable(svm: &mut LiteSVM, program: &Pubkey, elf: &[u8], authority: Option<&Pubkey>) {
    let program_data = program_data_address(program);
    let mut data = program_data_header(authority);
    data.extend_from_slice(elf);
    let lamports = svm.minimum_balance_for_rent_exemption(data.len());
    svm.set_account(program_data, solana_account::Account { lamports, data, owner: UPGRADEABLE_LOADER, executable: false, rent_epoch: 0 })
        .unwrap();
    let mut data = 2u32.to_le_bytes().to_vec();
    data.extend_from_slice(program_data.as_ref());
    let lamports = svm.minimum_balance_for_rent_exemption(data.len());
    svm.set_account(*program, solana_account::Account { lamports, data, owner: UPGRADEABLE_LOADER, executable: true, rent_epoch: 0 })
        .expect("the program loads");
}

/// Rewrites the Bins program's upgrade authority, as `solana program set-upgrade-authority` would.
pub fn set_upgrade_authority(svm: &mut LiteSVM, authority: Option<&Pubkey>) {
    let address = program_data_address(&bitkoko_bins::ID);
    let mut account = svm.get_account(&address).expect("the program is deployed upgradeable");
    account.data[..PROGRAM_DATA_HEADER].copy_from_slice(&program_data_header(authority));
    svm.set_account(address, account).unwrap();
}

pub fn program_elf() -> Vec<u8> {
    std::fs::read(PROGRAM_SO).expect("build the program first: see protocol/bins/README.md")
}

/// The Bins program is deployed upgradeable with no upgrade authority yet: `init_config` (and so
/// every test) first sets one with `set_upgrade_authority`.
pub fn setup() -> LiteSVM {
    let mut svm = LiteSVM::new();
    deploy_upgradeable(&mut svm, &bitkoko_bins::ID, &program_elf(), None);
    // BINS_CORE_SO runs the suite against another Core binary, e.g. the one deployed on devnet.
    let core = std::env::var("BINS_CORE_SO").unwrap_or_else(|_| CORE_SO.to_string());
    svm.add_program_from_file(mpl_core::ID, &core)
        .expect("run scripts/fetch-fixtures.sh first");
    let token_metadata = std::env::var("BINS_TOKEN_METADATA_SO").unwrap_or_else(|_| TOKEN_METADATA_SO.to_string());
    svm.add_program_from_file(mpl_token_metadata::ID, &token_metadata)
        .expect("run scripts/fetch-fixtures.sh first");
    let auth_rules = std::env::var("BINS_TOKEN_AUTH_RULES_SO").unwrap_or_else(|_| TOKEN_AUTH_RULES_SO.to_string());
    svm.add_program_from_file(TOKEN_AUTH_RULES, &auth_rules)
        .expect("run scripts/fetch-fixtures.sh first");
    svm
}

/// Loads the account copied from mainnet into `fixtures/mainnet-accounts/<label>.json`
/// (`npm run fetch-mainnet-accounts` in `client/`) and returns its address. Lamports are raised to
/// this runtime's rent minimum where mainnet's left them short; data and owner are unchanged.
pub fn load_mainnet_account(svm: &mut LiteSVM, label: &str) -> Pubkey {
    use base64::Engine;
    let path = format!("{MAINNET_ACCOUNTS}/{label}.json");
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}; run npm run fetch-mainnet-accounts"));
    let json: serde_json::Value = serde_json::from_str(&text).unwrap();
    let account = &json["account"];
    let data = base64::engine::general_purpose::STANDARD.decode(account["data"].as_str().unwrap()).unwrap();
    let lamports = account["lamports"].as_u64().unwrap().max(svm.minimum_balance_for_rent_exemption(data.len()));
    let address: Pubkey = account["address"].as_str().unwrap().parse().unwrap();
    let owner: Pubkey = account["owner"].as_str().unwrap().parse().unwrap();
    svm.set_account(address, solana_account::Account { lamports, data, owner, executable: false, rent_epoch: 0 })
        .unwrap();
    address
}

pub fn funded(svm: &mut LiteSVM) -> Keypair {
    let keypair = Keypair::new();
    svm.airdrop(&keypair.pubkey(), 10_000_000_000).unwrap();
    keypair
}

/// Sends one transaction; returns its compute units, or the error followed by the program logs.
/// The first signer pays.
pub fn send(svm: &mut LiteSVM, ixs: &[Instruction], signers: &[&Keypair]) -> Result<u64, String> {
    let tx = Transaction::new_signed_with_payer(ixs, Some(&signers[0].pubkey()), signers, svm.latest_blockhash());
    let result = svm.send_transaction(tx);
    svm.expire_blockhash();
    match result.error {
        None => Ok(result.units),
        Some(error) => Err(format!("{error}\n{}", result.logs.join("\n"))),
    }
}

/// Like `send`, with a compute-unit limit so the transaction runs out partway through.
pub fn send_with_limit(svm: &mut LiteSVM, ixs: &[Instruction], signers: &[&Keypair], units: u32) -> Result<u64, String> {
    let mut all = vec![ComputeBudgetInstruction::set_compute_unit_limit(units)];
    all.extend_from_slice(ixs);
    send(svm, &all, signers)
}

/// Serialized size of the transaction these instructions and signers would make.
pub fn tx_size(svm: &LiteSVM, ixs: &[Instruction], signers: &[&Keypair]) -> usize {
    let tx = Transaction::new_signed_with_payer(ixs, Some(&signers[0].pubkey()), signers, svm.latest_blockhash());
    1 + 64 * tx.signatures.len() + tx.message_data().len()
}

pub fn expect_error(result: Result<u64, String>, code: &str) {
    match result {
        Ok(_) => panic!("expected `{code}`, but the transaction succeeded"),
        Err(e) => assert!(e.contains(code), "expected `{code}`, got:\n{e}"),
    }
}

pub fn read<T: AccountDeserialize>(svm: &LiteSVM, address: &Pubkey) -> T {
    let account = svm.get_account(address).expect("account exists");
    T::try_deserialize(&mut account.data.as_slice()).unwrap()
}

pub fn exists(svm: &LiteSVM, address: &Pubkey) -> bool {
    svm.get_account(address).is_some_and(|a| a.lamports > 0)
}

pub fn now(svm: &LiteSVM) -> i64 {
    svm.clock().unix_timestamp
}

pub fn warp(svm: &mut LiteSVM, seconds: i64) {
    svm.set_unix_timestamp(now(svm) + seconds);
}

pub fn asset_owner(svm: &LiteSVM, asset: &Pubkey) -> Pubkey {
    let account = svm.get_account(asset).expect("asset exists");
    BaseAssetV1::from_bytes(&account.data).unwrap().owner
}

pub fn is_burned(svm: &LiteSVM, asset: &Pubkey) -> bool {
    let data = svm.get_account(asset).map(|a| a.data).unwrap_or_default();
    data.len() <= 1 && data.iter().all(|b| *b == 0)
}

/// Token balance of `owner`'s associated account, or 0 if it does not exist.
pub fn balance(svm: &LiteSVM, owner: &Pubkey, mint: &Pubkey) -> u64 {
    let ata = get_associated_token_address(owner, mint);
    if exists(svm, &ata) {
        read::<TokenAccount>(svm, &ata).amount
    } else {
        0
    }
}

// ---------------------------------------------------------------------------------------------
// Assets and mints
// ---------------------------------------------------------------------------------------------

/// A plain Core asset: no plugins, no collection. The only profile v0 accepts.
pub fn create_core_asset(svm: &mut LiteSVM, payer: &Keypair, owner: &Pubkey, name: &str) -> Pubkey {
    let asset = Keypair::new();
    let ix = CreateV1Builder::new()
        .asset(asset.pubkey())
        .payer(payer.pubkey())
        .owner(Some(*owner))
        .name(name.to_string())
        .uri(format!("https://example.invalid/{name}.json"))
        .instruction();
    send(svm, &[ix], &[payer, &asset]).unwrap();
    asset.pubkey()
}

/// A Core asset carrying an (empty) Attributes plugin.
pub fn create_core_asset_with_plugin(svm: &mut LiteSVM, payer: &Keypair, owner: &Pubkey) -> Pubkey {
    let asset = Keypair::new();
    let ix = CreateV1Builder::new()
        .asset(asset.pubkey())
        .payer(payer.pubkey())
        .owner(Some(*owner))
        .name("with-plugin".to_string())
        .uri("https://example.invalid/with-plugin.json".to_string())
        .plugins(vec![PluginAuthorityPair {
            plugin: Plugin::Attributes(Attributes { attribute_list: vec![] }),
            authority: None,
        }])
        .instruction();
    send(svm, &[ix], &[payer, &asset]).unwrap();
    asset.pubkey()
}

/// A Core asset inside a Core collection whose update authority is `payer`.
pub fn create_core_asset_in_collection(svm: &mut LiteSVM, payer: &Keypair, owner: &Pubkey) -> Pubkey {
    let collection = Keypair::new();
    let create_collection = CreateCollectionV1Builder::new()
        .collection(collection.pubkey())
        .payer(payer.pubkey())
        .name("collection".to_string())
        .uri("https://example.invalid/collection.json".to_string())
        .instruction();
    send(svm, &[create_collection], &[payer, &collection]).unwrap();
    let asset = Keypair::new();
    let ix = CreateV1Builder::new()
        .asset(asset.pubkey())
        .collection(Some(collection.pubkey()))
        .authority(Some(payer.pubkey()))
        .payer(payer.pubkey())
        .owner(Some(*owner))
        .name("in-collection".to_string())
        .uri("https://example.invalid/in-collection.json".to_string())
        .instruction();
    send(svm, &[ix], &[payer, &asset]).unwrap();
    asset.pubkey()
}

/// How the §3 off-chain setup makes the reward mint. `MintSpec::good(c)` is the valid setup;
/// tests change one field to make each invalid variant.
#[derive(Clone, Copy)]
pub struct MintSpec {
    pub decimals: u8,
    /// Minted into the campaign's reserve.
    pub reserve_amount: u64,
    /// Minted to the admin's own account instead of the reserve.
    pub elsewhere_amount: u64,
    pub revoke_mint_authority: bool,
    pub freeze_authority: bool,
}

impl MintSpec {
    pub fn good(cost: u64) -> Self {
        MintSpec {
            decimals: 0,
            reserve_amount: cost,
            elsewhere_amount: 0,
            revoke_mint_authority: true,
            freeze_authority: false,
        }
    }
}

pub fn create_reward_mint(svm: &mut LiteSVM, admin: &Keypair, campaign: &Pubkey, spec: MintSpec) -> Pubkey {
    let mint = Keypair::new();
    let a = admin.pubkey();
    let freeze = spec.freeze_authority.then_some(a);
    let mut ixs = vec![
        solana_system_interface::instruction::create_account(
            &a,
            &mint.pubkey(),
            svm.minimum_balance_for_rent_exemption(MINT_LEN),
            MINT_LEN as u64,
            &spl_token::ID,
        ),
        spl_token::instruction::initialize_mint2(&spl_token::ID, &mint.pubkey(), &a, freeze.as_ref(), spec.decimals)
            .unwrap(),
        spl_associated_token_account::instruction::create_associated_token_account(
            &a,
            campaign,
            &mint.pubkey(),
            &spl_token::ID,
        ),
        spl_token::instruction::mint_to(
            &spl_token::ID,
            &mint.pubkey(),
            &get_associated_token_address(campaign, &mint.pubkey()),
            &a,
            &[],
            spec.reserve_amount,
        )
        .unwrap(),
    ];
    if spec.elsewhere_amount > 0 {
        ixs.push(spl_associated_token_account::instruction::create_associated_token_account(
            &a,
            &a,
            &mint.pubkey(),
            &spl_token::ID,
        ));
        ixs.push(
            spl_token::instruction::mint_to(
                &spl_token::ID,
                &mint.pubkey(),
                &get_associated_token_address(&a, &mint.pubkey()),
                &a,
                &[],
                spec.elsewhere_amount,
            )
            .unwrap(),
        );
    }
    if spec.revoke_mint_authority {
        ixs.push(
            spl_token::instruction::set_authority(
                &spl_token::ID,
                &mint.pubkey(),
                None,
                spl_token::instruction::AuthorityType::MintTokens,
                &a,
                &[],
            )
            .unwrap(),
        );
    }
    send(svm, &ixs, &[admin, &mint]).unwrap();
    mint.pubkey()
}

// ---------------------------------------------------------------------------------------------
// Token Metadata NFTs and SPL tokens (§4.7, §4.8)
// ---------------------------------------------------------------------------------------------

/// A Token Metadata asset held in its owner's associated token account, with the accounts its
/// burn needs.
#[derive(Clone, Copy, Debug)]
pub struct TmNft {
    pub mint: Pubkey,
    pub owner: Pubkey,
    pub token: Pubkey,
    pub metadata: Pubkey,
    pub edition: Pubkey,
    /// pNFTs only.
    pub token_record: Option<Pubkey>,
    /// Set for a member of a verified collection.
    pub collection_metadata: Option<Pubkey>,
}

impl TmNft {
    pub fn addresses(mint: Pubkey, owner: Pubkey, programmable: bool) -> Self {
        let token = get_associated_token_address(&owner, &mint);
        TmNft {
            mint,
            owner,
            token,
            metadata: Metadata::find_pda(&mint).0,
            edition: MasterEdition::find_pda(&mint).0,
            token_record: programmable.then(|| TokenRecord::find_pda(&mint, &token).0),
            collection_metadata: None,
        }
    }
}

/// What to create with Token Metadata's `CreateV1` and `MintV1`.
#[derive(Clone)]
pub struct TmSpec {
    pub standard: TokenStandard,
    /// An unverified collection; `verify_collection` verifies it.
    pub collection: Option<Pubkey>,
    /// `Some` makes a sized collection parent.
    pub collection_details: Option<CollectionDetails>,
    pub print_supply: Option<PrintSupply>,
    /// A pNFT's Token Auth Rules rule set.
    pub rule_set: Option<Pubkey>,
    pub amount: u64,
}

impl TmSpec {
    pub fn nft() -> Self {
        TmSpec {
            standard: TokenStandard::NonFungible,
            collection: None,
            collection_details: None,
            // Token Metadata requires a print supply for non-fungibles; zero means a one-of-one.
            print_supply: Some(PrintSupply::Zero),
            rule_set: None,
            amount: 1,
        }
    }

    pub fn pnft() -> Self {
        TmSpec { standard: TokenStandard::ProgrammableNonFungible, ..Self::nft() }
    }
}

/// Creates a Token Metadata asset with `payer` as update authority and mints it to `owner`.
pub fn create_tm(svm: &mut LiteSVM, payer: &Keypair, owner: &Pubkey, spec: TmSpec) -> TmNft {
    let mint = Keypair::new();
    let programmable = spec.standard == TokenStandard::ProgrammableNonFungible;
    let fungible = matches!(spec.standard, TokenStandard::Fungible | TokenStandard::FungibleAsset);
    let nft = TmNft::addresses(mint.pubkey(), *owner, programmable);
    let edition = (!fungible).then_some(nft.edition);
    let mut create = TmCreateV1Builder::new();
    create
        .metadata(nft.metadata)
        .master_edition(edition)
        .mint(mint.pubkey(), true)
        .authority(payer.pubkey())
        .payer(payer.pubkey())
        .update_authority(payer.pubkey(), true)
        .spl_token_program(Some(spl_token::ID))
        .name("junk".to_string())
        .uri("https://example.invalid/junk.json".to_string())
        .seller_fee_basis_points(0)
        .token_standard(spec.standard.clone());
    if let Some(key) = spec.collection {
        create.collection(Collection { verified: false, key });
    }
    if let Some(details) = spec.collection_details {
        create.collection_details(details);
    }
    if let Some(supply) = spec.print_supply {
        create.print_supply(supply);
    }
    if let Some(rule_set) = spec.rule_set {
        create.rule_set(rule_set);
    }
    if fungible {
        create.decimals(0);
    }
    let mint_to = TmMintV1Builder::new()
        .token(nft.token)
        .token_owner(Some(*owner))
        .metadata(nft.metadata)
        .master_edition(edition)
        .token_record(nft.token_record)
        .mint(mint.pubkey())
        .authority(payer.pubkey())
        .payer(payer.pubkey())
        .amount(spec.amount)
        .instruction();
    send(svm, &[create.instruction(), mint_to], &[payer, &mint]).unwrap();
    nft
}

/// Verifies `nft` as a member of `collection_mint`, signed by the collection's update authority.
pub fn verify_collection(svm: &mut LiteSVM, authority: &Keypair, nft: &mut TmNft, collection_mint: &Pubkey) {
    let collection_metadata = Metadata::find_pda(collection_mint).0;
    let ix = VerifyCollectionV1Builder::new()
        .authority(authority.pubkey())
        .metadata(nft.metadata)
        .collection_mint(*collection_mint)
        .collection_metadata(Some(collection_metadata))
        .collection_master_edition(Some(MasterEdition::find_pda(collection_mint).0))
        .instruction();
    send(svm, &[ix], &[authority]).unwrap();
    nft.collection_metadata = Some(collection_metadata);
}

/// Prints edition 1 of `master` (which must have a print supply) to `master`'s owner. Returns the
/// print as a `TmNft` whose `edition` is the print's edition account.
pub fn print_edition(svm: &mut LiteSVM, update_authority: &Keypair, holder: &Keypair, master: &TmNft) -> TmNft {
    let mint = Keypair::new();
    let print = TmNft::addresses(mint.pubkey(), holder.pubkey(), false);
    let ix = PrintV1Builder::new()
        .edition_metadata(print.metadata)
        .edition(print.edition)
        .edition_mint(mint.pubkey(), true)
        .edition_token_account_owner(holder.pubkey())
        .edition_token_account(print.token)
        .edition_mint_authority(holder.pubkey())
        .master_edition(master.edition)
        .edition_marker_pda(EditionMarker::find_pda(&master.mint, "0").0)
        .payer(holder.pubkey())
        .master_token_account_owner(holder.pubkey())
        .master_token_account(master.token)
        .master_metadata(master.metadata)
        .update_authority(update_authority.pubkey())
        .spl_token_program(spl_token::ID)
        .spl_ata_program(spl_associated_token_account::ID)
        .edition_number(1)
        .instruction();
    send(svm, &[ix], &[holder, &mint]).unwrap();
    print
}

/// A legacy SPL mint with `decimals`, `authority` as mint authority (and freeze authority if
/// `freezable`), and `amount` minted to `owner`'s associated account.
pub fn create_junk_tokens(
    svm: &mut LiteSVM,
    authority: &Keypair,
    owner: &Pubkey,
    decimals: u8,
    amount: u64,
    freezable: bool,
) -> Pubkey {
    let mint = Keypair::new();
    let a = authority.pubkey();
    let freeze = freezable.then_some(a);
    let ixs = [
        solana_system_interface::instruction::create_account(
            &a,
            &mint.pubkey(),
            svm.minimum_balance_for_rent_exemption(MINT_LEN),
            MINT_LEN as u64,
            &spl_token::ID,
        ),
        spl_token::instruction::initialize_mint2(&spl_token::ID, &mint.pubkey(), &a, freeze.as_ref(), decimals).unwrap(),
        spl_associated_token_account::instruction::create_associated_token_account(&a, owner, &mint.pubkey(), &spl_token::ID),
        spl_token::instruction::mint_to(
            &spl_token::ID,
            &mint.pubkey(),
            &get_associated_token_address(owner, &mint.pubkey()),
            &a,
            &[],
            amount,
        )
        .unwrap(),
    ];
    send(svm, &ixs, &[authority, &mint]).unwrap();
    mint.pubkey()
}

/// Reads a Token Metadata metadata account.
pub fn read_metadata(svm: &LiteSVM, address: &Pubkey) -> Metadata {
    Metadata::from_bytes(&svm.get_account(address).expect("metadata exists").data).unwrap()
}

pub fn token_supply(svm: &LiteSVM, mint: &Pubkey) -> u64 {
    read::<Mint>(svm, mint).supply
}

// ---------------------------------------------------------------------------------------------
// Program instructions
// ---------------------------------------------------------------------------------------------

fn ix(accounts: impl ToAccountMetas, data: impl InstructionData) -> Instruction {
    Instruction {
        program_id: bitkoko_bins::ID,
        accounts: accounts.to_account_metas(None),
        data: data.data(),
    }
}

/// The same vault instruction (activate, close, redeem, return) naming the Bin's collection: the
/// optional `bin_collection` account is each one's last, and Anchor fills an absent one with the
/// program ID.
pub fn with_collection(mut ix: Instruction, collection: &Pubkey) -> Instruction {
    let last = ix.accounts.last_mut().expect("a vault instruction has accounts");
    assert_eq!(last.pubkey, bitkoko_bins::ID, "the last account must be the absent bin_collection");
    *last = anchor_lang::solana_program::instruction::AccountMeta::new_readonly(*collection, false);
    ix
}

/// `init_config` signed by `authority`, naming `admin`.
pub fn init_config_ix(authority: &Pubkey, admin: &Pubkey, mint: &Pubkey, p: &Pdas) -> Instruction {
    ix(
        accounts::InitConfig {
            authority: *authority,
            config: p.config,
            reward_mint: *mint,
            program: bitkoko_bins::ID,
            program_data: program_data_address(&bitkoko_bins::ID),
            system_program: system_program::ID,
        },
        instruction::InitConfig { admin: *admin },
    )
}

/// Makes a fresh key the upgrade authority and initializes the config with `admin` as admin; the
/// program refuses an admin that is the upgrade authority (D8). Returns the upgrade authority.
pub fn init_config(svm: &mut LiteSVM, admin: &Keypair, mint: &Pubkey, p: &Pdas) -> Keypair {
    let upgrader = funded(svm);
    set_upgrade_authority(svm, Some(&upgrader.pubkey()));
    send(svm, &[init_config_ix(&upgrader.pubkey(), &admin.pubkey(), mint, p)], &[&upgrader]).unwrap();
    upgrader
}

pub fn set_pause_ix(admin: &Pubkey, p: &Pdas, paused: bool) -> Instruction {
    ix(
        accounts::SetPause {
            admin: *admin,
            config: p.config,
        },
        instruction::SetPause { paused },
    )
}

/// Activation with the admin, the depositor, as the Bin's recovery recipient.
pub fn activate_ix(admin: &Pubkey, asset: &Pubkey, mint: &Pubkey, p: &Pdas, cost: u64, close_after: i64) -> Instruction {
    activate_ix_with_recovery(admin, asset, mint, p, cost, close_after, admin)
}

pub fn activate_ix_with_recovery(
    admin: &Pubkey,
    asset: &Pubkey,
    mint: &Pubkey,
    p: &Pdas,
    cost: u64,
    close_after: i64,
    recovery: &Pubkey,
) -> Instruction {
    ix(
        accounts::ActivateBin {
            admin: *admin,
            config: p.config,
            asset: *asset,
            bin: p.bin,
            campaign: p.campaign,
            reward_mint: *mint,
            reserve: p.reserve(mint),
            mpl_core_program: mpl_core::ID,
            system_program: system_program::ID,
            bin_collection: None,
        },
        instruction::ActivateBin {
            cost,
            terms_hash: [7; 32],
            close_after,
            recovery: *recovery,
        },
    )
}

pub fn create_permit_ix(admin: &Pubkey, p: &Pdas, source: &Pubkey, owner: &Pubkey, reward: u64, deadline: i64) -> Instruction {
    ix(
        accounts::CreatePermit {
            admin: *admin,
            config: p.config,
            bin: p.bin,
            campaign: p.campaign,
            source_asset: *source,
            permit: p.permit(source),
            system_program: system_program::ID,
        },
        instruction::CreatePermit {
            owner: *owner,
            reward,
            deadline,
            terms_hash: [9; 32],
        },
    )
}

/// `replace_permit` for revision `revision` of `source`'s permit, issuing revision `revision + 1`.
pub fn replace_permit_ix(admin: &Pubkey, p: &Pdas, source: &Pubkey, revision: u32, owner: &Pubkey, reward: u64, deadline: i64) -> Instruction {
    ix(
        accounts::ReplacePermit {
            admin: *admin,
            config: p.config,
            bin: p.bin,
            campaign: p.campaign,
            source_asset: *source,
            old_permit: p.permit_at(source, revision),
            permit: p.permit_at(source, revision + 1),
            system_program: system_program::ID,
        },
        instruction::ReplacePermit {
            owner: *owner,
            reward,
            deadline,
            terms_hash: [10; 32],
        },
    )
}

pub fn revoke_permit_ix(admin: &Pubkey, p: &Pdas, permit: &Pubkey) -> Instruction {
    ix(
        accounts::RevokePermit { admin: *admin, config: p.config, permit: *permit },
        instruction::RevokePermit {},
    )
}

/// `replace_token_permit` for revision `revision` of `owner`'s permit for `junk_mint`.
#[allow(clippy::too_many_arguments)]
pub fn replace_token_permit_ix(
    admin: &Pubkey,
    p: &Pdas,
    junk_mint: &Pubkey,
    owner: &Pubkey,
    revision: u32,
    amount: u64,
    reward: u64,
    deadline: i64,
) -> Instruction {
    ix(
        accounts::ReplaceTokenPermit {
            admin: *admin,
            config: p.config,
            bin: p.bin,
            campaign: p.campaign,
            mint: *junk_mint,
            old_permit: p.token_permit_at(junk_mint, owner, revision),
            permit: p.token_permit_at(junk_mint, owner, revision + 1),
            system_program: system_program::ID,
        },
        instruction::ReplaceTokenPermit {
            amount,
            reward,
            deadline,
            terms_hash: [10; 32],
        },
    )
}

pub fn revoke_token_permit_ix(admin: &Pubkey, p: &Pdas, permit: &Pubkey) -> Instruction {
    ix(
        accounts::RevokeTokenPermit { admin: *admin, config: p.config, permit: *permit },
        instruction::RevokeTokenPermit {},
    )
}

/// The accounts of a correct intake, for tests that substitute one of them.
pub fn retire_accounts(owner: &Pubkey, p: &Pdas, source: &Pubkey, mint: &Pubkey) -> accounts::RetireAndReward {
    accounts::RetireAndReward {
        owner: *owner,
        config: p.config,
        bin: p.bin,
        campaign: p.campaign,
        permit: p.permit(source),
        source_asset: *source,
        receipt: receipt_address(source),
        reward_mint: *mint,
        reserve: p.reserve(mint),
        owner_token: get_associated_token_address(owner, mint),
        mpl_core_program: mpl_core::ID,
        token_program: spl_token::ID,
        associated_token_program: spl_associated_token_account::ID,
        system_program: system_program::ID,
    }
}

pub fn retire_ix_with(accounts: accounts::RetireAndReward) -> Instruction {
    ix(accounts, instruction::RetireAndReward {})
}

pub fn retire_ix(owner: &Pubkey, p: &Pdas, source: &Pubkey, mint: &Pubkey) -> Instruction {
    retire_ix_with(retire_accounts(owner, p, source, mint))
}

/// The accounts of a correct Token Metadata intake, for tests that substitute one of them.
pub fn retire_nft_accounts(owner: &Pubkey, p: &Pdas, nft: &TmNft, mint: &Pubkey) -> accounts::RetireMetadataNftAndReward {
    accounts::RetireMetadataNftAndReward {
        owner: *owner,
        config: p.config,
        bin: p.bin,
        campaign: p.campaign,
        permit: p.permit(&nft.mint),
        nft_mint: nft.mint,
        nft_token: nft.token,
        metadata: nft.metadata,
        edition: nft.edition,
        token_record: nft.token_record,
        collection_metadata: nft.collection_metadata,
        receipt: receipt_address(&nft.mint),
        reward_mint: *mint,
        reserve: p.reserve(mint),
        owner_token: get_associated_token_address(owner, mint),
        token_metadata_program: mpl_token_metadata::ID,
        sysvar_instructions: anchor_lang::solana_program::sysvar::instructions::ID,
        token_program: spl_token::ID,
        associated_token_program: spl_associated_token_account::ID,
        system_program: system_program::ID,
    }
}

pub fn retire_nft_ix_with(accounts: accounts::RetireMetadataNftAndReward) -> Instruction {
    ix(accounts, instruction::RetireMetadataNftAndReward {})
}

pub fn retire_nft_ix(owner: &Pubkey, p: &Pdas, nft: &TmNft, mint: &Pubkey) -> Instruction {
    retire_nft_ix_with(retire_nft_accounts(owner, p, nft, mint))
}

pub fn create_token_permit_ix(
    admin: &Pubkey,
    p: &Pdas,
    junk_mint: &Pubkey,
    owner: &Pubkey,
    amount: u64,
    reward: u64,
    deadline: i64,
) -> Instruction {
    ix(
        accounts::CreateTokenPermit {
            admin: *admin,
            config: p.config,
            bin: p.bin,
            campaign: p.campaign,
            mint: *junk_mint,
            permit: p.token_permit(junk_mint, owner),
            system_program: system_program::ID,
        },
        instruction::CreateTokenPermit {
            owner: *owner,
            amount,
            reward,
            deadline,
            terms_hash: [9; 32],
        },
    )
}

/// The accounts of a correct SPL intake from `owner`'s associated account.
pub fn retire_tokens_accounts(owner: &Pubkey, p: &Pdas, junk_mint: &Pubkey, mint: &Pubkey) -> accounts::RetireTokensAndReward {
    let permit = p.token_permit(junk_mint, owner);
    accounts::RetireTokensAndReward {
        owner: *owner,
        config: p.config,
        bin: p.bin,
        campaign: p.campaign,
        permit,
        mint: *junk_mint,
        source_token: get_associated_token_address(owner, junk_mint),
        receipt: token_receipt_address(&permit),
        reward_mint: *mint,
        reserve: p.reserve(mint),
        owner_token: get_associated_token_address(owner, mint),
        token_program: spl_token::ID,
        associated_token_program: spl_associated_token_account::ID,
        system_program: system_program::ID,
    }
}

/// The accounts of an SPL intake against revision `revision` of the owner's token permit.
pub fn retire_tokens_accounts_at(owner: &Pubkey, p: &Pdas, junk_mint: &Pubkey, mint: &Pubkey, revision: u32) -> accounts::RetireTokensAndReward {
    let permit = p.token_permit_at(junk_mint, owner, revision);
    accounts::RetireTokensAndReward {
        permit,
        receipt: token_receipt_address(&permit),
        ..retire_tokens_accounts(owner, p, junk_mint, mint)
    }
}

pub fn retire_tokens_ix_with(accounts: accounts::RetireTokensAndReward) -> Instruction {
    ix(accounts, instruction::RetireTokensAndReward {})
}

pub fn retire_tokens_ix(owner: &Pubkey, p: &Pdas, junk_mint: &Pubkey, mint: &Pubkey) -> Instruction {
    retire_tokens_ix_with(retire_tokens_accounts(owner, p, junk_mint, mint))
}

/// `recovery` is the Bin's recovery recipient, which receives the Bin if no token is left.
pub fn close_ix(caller: &Pubkey, recovery: &Pubkey, p: &Pdas, asset: &Pubkey, mint: &Pubkey) -> Instruction {
    ix(
        accounts::CloseCampaign {
            caller: *caller,
            config: p.config,
            bin: p.bin,
            campaign: p.campaign,
            reward_mint: *mint,
            reserve: p.reserve(mint),
            bin_asset: *asset,
            recovery: *recovery,
            mpl_core_program: mpl_core::ID,
            token_program: spl_token::ID,
            system_program: system_program::ID,
            bin_collection: None,
        },
        instruction::CloseCampaign {},
    )
}

/// A redemption that accepts burning whatever is outstanding; `redeem_ix_at_most` sets a bound.
pub fn redeem_ix(redeemer: &Pubkey, recipient: &Pubkey, p: &Pdas, asset: &Pubkey, mint: &Pubkey) -> Instruction {
    redeem_ix_at_most(redeemer, recipient, p, asset, mint, u64::MAX)
}

pub fn redeem_ix_at_most(redeemer: &Pubkey, recipient: &Pubkey, p: &Pdas, asset: &Pubkey, mint: &Pubkey, max_tokens_to_burn: u64) -> Instruction {
    ix(
        accounts::RedeemBin {
            redeemer: *redeemer,
            recipient: *recipient,
            config: p.config,
            bin: p.bin,
            campaign: p.campaign,
            reward_mint: *mint,
            reserve: p.reserve(mint),
            redeemer_token: get_associated_token_address(redeemer, mint),
            bin_asset: *asset,
            redemption: p.redemption(),
            mpl_core_program: mpl_core::ID,
            token_program: spl_token::ID,
            system_program: system_program::ID,
            bin_collection: None,
        },
        instruction::RedeemBin { max_tokens_to_burn },
    )
}

pub fn return_unclaimed_ix(caller: &Pubkey, recovery: &Pubkey, p: &Pdas, asset: &Pubkey, mint: &Pubkey) -> Instruction {
    ix(
        accounts::ReturnUnclaimedBin {
            caller: *caller,
            config: p.config,
            bin: p.bin,
            campaign: p.campaign,
            reward_mint: *mint,
            reserve: p.reserve(mint),
            bin_asset: *asset,
            recovery: *recovery,
            mpl_core_program: mpl_core::ID,
            system_program: system_program::ID,
            bin_collection: None,
        },
        instruction::ReturnUnclaimedBin {},
    )
}

/// Recomputes the §6 history chain from receipt addresses in order.
pub fn recompute_head(svm: &LiteSVM, receipts: &[Pubkey]) -> [u8; 32] {
    let mut head = [0u8; 32];
    for address in receipts {
        let data = svm.get_account(address).unwrap().data;
        head = chain_step(&head, address, &data[8..]);
    }
    head
}

pub fn chain_step(prior: &[u8; 32], receipt: &Pubkey, receipt_data: &[u8]) -> [u8; 32] {
    let receipt_hash = hashv(&[receipt_data]);
    hashv(&[HISTORY_DOMAIN, prior, receipt.as_ref(), receipt_hash.as_ref()]).to_bytes()
}

// ---------------------------------------------------------------------------------------------
// An activated pilot
// ---------------------------------------------------------------------------------------------

/// The protocol state a rejected transaction must not change:
/// (U, P, reserve balance, supply, receipt count, history head).
pub fn snapshot(pilot: &Pilot) -> (u64, u64, u64, u64, u64, [u8; 32]) {
    let campaign = pilot.campaign();
    let bin = pilot.bin();
    (
        campaign.unallocated,
        campaign.paid,
        pilot.reserve_balance(),
        pilot.supply(),
        bin.receipt_count,
        bin.history_head,
    )
}

/// Raises the compute limit 1,000 units at a time until the transaction fails after `marker`
/// appeared in its logs, and returns that limit. Panics if it succeeds first.
pub fn fail_after(svm: &mut LiteSVM, ix: &Instruction, signer: &Keypair, marker: &str) -> u32 {
    for units in (5_000..400_000).step_by(1_000) {
        match send_with_limit(svm, &[ix.clone()], &[signer], units) {
            Ok(_) => panic!("succeeded at {units} units before a failure after `{marker}`"),
            Err(logs) if logs.contains(marker) => {
                // Running out of compute is logged as "exceeded CUs meter" inside a program's
                // instructions, or as "Computational budget exceeded" when it happens at a
                // syscall or CPI boundary. Either way it is the injected failure, nothing else.
                assert!(
                    logs.contains("exceeded CUs meter") || logs.contains("Computational budget exceeded"),
                    "unexpected failure:\n{logs}"
                );
                return units;
            }
            Err(_) => {}
        }
    }
    panic!("no failure after `{marker}` found");
}

/// A deployment with config initialized and one Bin activated: the starting point of most tests.
pub struct Pilot {
    pub svm: LiteSVM,
    pub admin: Keypair,
    pub bin_asset: Pubkey,
    pub mint: Pubkey,
    pub p: Pdas,
    pub t0: i64,
    pub cost: u64,
}

impl Pilot {
    /// Activated with cost `cost` and `close_after` one day out.
    pub fn activated(cost: u64) -> Self {
        let mut svm = setup();
        let admin = funded(&mut svm);
        let bin_asset = create_core_asset(&mut svm, &admin, &admin.pubkey(), "bin");
        let p = Pdas::for_asset(&bin_asset);
        let mint = create_reward_mint(&mut svm, &admin, &p.campaign, MintSpec::good(cost));
        let t0 = now(&svm);
        init_config(&mut svm, &admin, &mint, &p);
        send(
            &mut svm,
            &[activate_ix(&admin.pubkey(), &bin_asset, &mint, &p, cost, t0 + DAY)],
            &[&admin],
        )
        .unwrap();
        Pilot { svm, admin, bin_asset, mint, p, t0, cost }
    }

    pub fn user(&mut self) -> Keypair {
        funded(&mut self.svm)
    }

    pub fn junk(&mut self, owner: &Pubkey) -> Pubkey {
        create_core_asset(&mut self.svm, &self.admin, owner, "junk")
    }

    /// A permit valid for one hour from activation.
    pub fn permit(&mut self, source: &Pubkey, owner: &Pubkey, reward: u64) -> Result<u64, String> {
        let ix = create_permit_ix(&self.admin.pubkey(), &self.p, source, owner, reward, self.t0 + HOUR);
        send(&mut self.svm, &[ix], &[&self.admin])
    }

    /// A fresh junk asset for `owner` with a permit for `reward`.
    pub fn permitted_junk(&mut self, owner: &Pubkey, reward: u64) -> Pubkey {
        let source = self.junk(owner);
        self.permit(&source, owner, reward).unwrap();
        source
    }

    /// A Token Metadata asset for `owner`, created by the admin.
    pub fn tm(&mut self, owner: &Pubkey, spec: TmSpec) -> TmNft {
        let admin = self.admin.insecure_clone();
        create_tm(&mut self.svm, &admin, owner, spec)
    }

    /// A fresh Token Metadata asset for `owner` with a permit for `reward`.
    pub fn permitted_tm(&mut self, owner: &Pubkey, spec: TmSpec, reward: u64) -> TmNft {
        let nft = self.tm(owner, spec);
        self.permit(&nft.mint, owner, reward).unwrap();
        nft
    }

    pub fn retire_nft(&mut self, owner: &Keypair, nft: &TmNft) -> Result<u64, String> {
        let ix = retire_nft_ix(&owner.pubkey(), &self.p, nft, &self.mint);
        send(&mut self.svm, &[ix], &[owner])
    }

    /// Fresh junk tokens (`decimals` 6) in `owner`'s associated account; the admin is mint authority.
    pub fn junk_tokens(&mut self, owner: &Pubkey, amount: u64) -> Pubkey {
        let admin = self.admin.insecure_clone();
        create_junk_tokens(&mut self.svm, &admin, owner, 6, amount, false)
    }

    /// A token permit valid for one hour from activation.
    pub fn token_permit(&mut self, junk_mint: &Pubkey, owner: &Pubkey, amount: u64, reward: u64) -> Result<u64, String> {
        let ix = create_token_permit_ix(&self.admin.pubkey(), &self.p, junk_mint, owner, amount, reward, self.t0 + HOUR);
        send(&mut self.svm, &[ix], &[&self.admin])
    }

    /// Fresh junk tokens for `owner` (`held` units) with a permit to retire `amount` for `reward`.
    pub fn permitted_tokens(&mut self, owner: &Pubkey, held: u64, amount: u64, reward: u64) -> Pubkey {
        let junk_mint = self.junk_tokens(owner, held);
        self.token_permit(&junk_mint, owner, amount, reward).unwrap();
        junk_mint
    }

    pub fn retire_tokens(&mut self, owner: &Keypair, junk_mint: &Pubkey) -> Result<u64, String> {
        let ix = retire_tokens_ix(&owner.pubkey(), &self.p, junk_mint, &self.mint);
        send(&mut self.svm, &[ix], &[owner])
    }

    pub fn retire(&mut self, owner: &Keypair, source: &Pubkey) -> Result<u64, String> {
        let ix = retire_ix(&owner.pubkey(), &self.p, source, &self.mint);
        send(&mut self.svm, &[ix], &[owner])
    }

    pub fn close(&mut self, caller: &Keypair) -> Result<u64, String> {
        let ix = close_ix(&caller.pubkey(), &self.admin.pubkey(), &self.p, &self.bin_asset, &self.mint);
        send(&mut self.svm, &[ix], &[caller])
    }

    pub fn close_by_admin(&mut self) -> Result<u64, String> {
        let ix = close_ix(&self.admin.pubkey(), &self.admin.pubkey(), &self.p, &self.bin_asset, &self.mint);
        send(&mut self.svm, &[ix], &[&self.admin])
    }

    pub fn redeem(&mut self, redeemer: &Keypair, recipient: &Pubkey) -> Result<u64, String> {
        let ix = redeem_ix(&redeemer.pubkey(), recipient, &self.p, &self.bin_asset, &self.mint);
        send(&mut self.svm, &[ix], &[redeemer])
    }

    pub fn redeem_at_most(&mut self, redeemer: &Keypair, recipient: &Pubkey, max_tokens_to_burn: u64) -> Result<u64, String> {
        let ix = redeem_ix_at_most(&redeemer.pubkey(), recipient, &self.p, &self.bin_asset, &self.mint, max_tokens_to_burn);
        send(&mut self.svm, &[ix], &[redeemer])
    }

    /// `return_unclaimed_bin` called by `caller`, naming the admin, the Pilot's recovery recipient.
    pub fn return_unclaimed(&mut self, caller: &Keypair) -> Result<u64, String> {
        let ix = return_unclaimed_ix(&caller.pubkey(), &self.admin.pubkey(), &self.p, &self.bin_asset, &self.mint);
        send(&mut self.svm, &[ix], &[caller])
    }

    /// Supply less the reserve's balance: what a redemption would burn now (§4.6).
    pub fn outstanding(&self) -> u64 {
        self.supply() - self.reserve_balance()
    }

    pub fn set_pause(&mut self, paused: bool) -> Result<u64, String> {
        let ix = set_pause_ix(&self.admin.pubkey(), &self.p, paused);
        send(&mut self.svm, &[ix], &[&self.admin])
    }

    pub fn ensure_token_account(&mut self, owner: &Keypair) {
        let ix = spl_associated_token_account::instruction::create_associated_token_account_idempotent(
            &owner.pubkey(),
            &owner.pubkey(),
            &self.mint,
            &spl_token::ID,
        );
        send(&mut self.svm, &[ix], &[owner]).unwrap();
    }

    /// Moves tokens between associated accounts, creating the destination if needed.
    pub fn give(&mut self, from: &Keypair, to: &Pubkey, amount: u64) {
        let create = spl_associated_token_account::instruction::create_associated_token_account_idempotent(
            &from.pubkey(),
            to,
            &self.mint,
            &spl_token::ID,
        );
        let transfer = spl_token::instruction::transfer(
            &spl_token::ID,
            &get_associated_token_address(&from.pubkey(), &self.mint),
            &get_associated_token_address(to, &self.mint),
            &from.pubkey(),
            &[],
            amount,
        )
        .unwrap();
        send(&mut self.svm, &[create, transfer], &[from]).unwrap();
    }

    /// Sends tokens straight into the campaign reserve (not through the program).
    pub fn send_to_reserve(&mut self, from: &Keypair, amount: u64) {
        let transfer = spl_token::instruction::transfer(
            &spl_token::ID,
            &get_associated_token_address(&from.pubkey(), &self.mint),
            &self.p.reserve(&self.mint),
            &from.pubkey(),
            &[],
            amount,
        )
        .unwrap();
        send(&mut self.svm, &[transfer], &[from]).unwrap();
    }

    /// A holder burns their own tokens (E in spec §5).
    pub fn holder_burn(&mut self, holder: &Keypair, amount: u64) {
        let burn = spl_token::instruction::burn(
            &spl_token::ID,
            &get_associated_token_address(&holder.pubkey(), &self.mint),
            &self.mint,
            &holder.pubkey(),
            &[],
            amount,
        )
        .unwrap();
        send(&mut self.svm, &[burn], &[holder]).unwrap();
    }

    pub fn balance(&self, owner: &Pubkey) -> u64 {
        balance(&self.svm, owner, &self.mint)
    }

    pub fn reserve_balance(&self) -> u64 {
        read::<TokenAccount>(&self.svm, &self.p.reserve(&self.mint)).amount
    }

    pub fn supply(&self) -> u64 {
        read::<Mint>(&self.svm, &self.mint).supply
    }

    pub fn campaign(&self) -> Campaign {
        read(&self.svm, &self.p.campaign)
    }

    pub fn bin(&self) -> Bin {
        read(&self.svm, &self.p.bin)
    }

    pub fn warp(&mut self, seconds: i64) {
        warp(&mut self.svm, seconds);
    }
}
