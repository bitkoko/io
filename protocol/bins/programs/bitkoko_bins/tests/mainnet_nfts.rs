//! Spec §4.7 on real mainnet NFTs: 2021 and 2022 NFTs, one with no recorded token standard, and
//! pNFTs with Metaplex's rule set, all members of verified collections. The non-programmable ones
//! are also tried with their master edition rewritten into the original V1 layout. Their mint,
//! metadata, master edition and collection metadata are copied byte for byte from mainnet into
//! `fixtures/mainnet-nfts/` (`npm run fetch-mainnet-nfts` in `client/`), and the rule set into
//! `fixtures/mainnet-accounts/` (`npm run fetch-mainnet-accounts`). The tests give a user of their
//! own the token account, and for a pNFT an unlocked token record, because the real holders'
//! accounts cannot be signed for.

mod common;
use anchor_lang::solana_program::program_option::COption;
use anchor_lang::solana_program::program_pack::Pack;
use anchor_lang::solana_program::sysvar;
use base64::Engine;
use common::*;
use mpl_token_metadata::instructions::{
    ConvertMasterEditionV1ToV2Builder, DelegateStakingV1Builder, LockV1Builder, SetTokenStandardBuilder, UnlockV1Builder,
};
use mpl_token_metadata::types::{Key as MetadataKey, ProgrammableConfig, TokenState};
use solana_account::Account;
use spl_token::state::{Account as SplAccount, AccountState};

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/mainnet-nfts");

struct Fixture {
    label: String,
    mint: Pubkey,
    standard: String,
    collection_metadata: Pubkey,
}

/// Loads one fixture's accounts into `svm`. Lamports are raised to this test runtime's rent
/// minimum where mainnet's (lower) rent left them short; data and owners are unchanged.
fn load(svm: &mut LiteSVM, path: &std::path::Path) -> Fixture {
    let json: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let accounts = json["accounts"].as_object().unwrap();
    for account in accounts.values() {
        let data = base64::engine::general_purpose::STANDARD.decode(account["data"].as_str().unwrap()).unwrap();
        let lamports = account["lamports"].as_u64().unwrap().max(svm.minimum_balance_for_rent_exemption(data.len()));
        let address: Pubkey = account["address"].as_str().unwrap().parse().unwrap();
        let owner: Pubkey = account["owner"].as_str().unwrap().parse().unwrap();
        svm.set_account(address, Account { lamports, data, owner, executable: false, rent_epoch: 0 }).unwrap();
    }
    let address = |role: &str| accounts[role]["address"].as_str().unwrap().parse::<Pubkey>().unwrap();
    Fixture {
        label: json["label"].as_str().unwrap().to_string(),
        mint: address("mint"),
        standard: json["summary"]["tokenStandard"].as_str().unwrap().to_string(),
        collection_metadata: address("collection_metadata"),
    }
}

/// Gives `owner` the NFT: an associated token account holding it (frozen, as Token Metadata keeps
/// every pNFT's account) and, for a pNFT, an unlocked token record with no delegate.
fn hand_to(svm: &mut LiteSVM, fixture: &Fixture, owner: &Pubkey) -> TmNft {
    let programmable = fixture.standard == "ProgrammableNonFungible";
    let mut nft = TmNft::addresses(fixture.mint, *owner, programmable);
    nft.collection_metadata = Some(fixture.collection_metadata);

    let token = SplAccount {
        mint: fixture.mint,
        owner: *owner,
        amount: 1,
        delegate: COption::None,
        state: if programmable { AccountState::Frozen } else { AccountState::Initialized },
        is_native: COption::None,
        delegated_amount: 0,
        close_authority: COption::None,
    };
    let mut data = vec![0; SplAccount::LEN];
    token.pack_into_slice(&mut data);
    let lamports = svm.minimum_balance_for_rent_exemption(data.len());
    svm.set_account(nft.token, Account { lamports, data, owner: spl_token::ID, executable: false, rent_epoch: 0 }).unwrap();

    if let Some(record) = nft.token_record {
        // Borsh layout of Token Metadata's TokenRecord: key, bump, state (0 = Unlocked), then four
        // empty options (rule set revision, delegate, delegate role, locked transfer), zero-padded
        // to the account's fixed length.
        let bump = TokenRecord::find_pda(&fixture.mint, &nft.token).1;
        let mut data = vec![MetadataKey::TokenRecord as u8, bump, 0, 0, 0, 0, 0];
        data.resize(TokenRecord::LEN, 0);
        let parsed = TokenRecord::from_bytes(&data).unwrap();
        assert!(parsed.delegate.is_none() && parsed.rule_set_revision.is_none());
        let lamports = svm.minimum_balance_for_rent_exemption(data.len());
        svm.set_account(record, Account { lamports, data, owner: mpl_token_metadata::ID, executable: false, rent_epoch: 0 }).unwrap();
    }
    nft
}

fn collection_size(svm: &LiteSVM, collection_metadata: &Pubkey) -> Option<u64> {
    match read_metadata(svm, collection_metadata).collection_details {
        Some(CollectionDetails::V1 { size }) => Some(size),
        _ => None,
    }
}

/// Every copied mainnet NFT retires completely into one Bin: supply 0, token account, edition and
/// token record closed, metadata closed or reset to `Uninitialized`, a sized collection one
/// smaller, the reward paid and a method-2 receipt in one history chain.
#[test]
fn real_mainnet_nfts_and_pnfts_retire_completely() {
    let mut pilot = Pilot::activated(1_000);
    let alice = pilot.user();
    let mut paths: Vec<_> = std::fs::read_dir(FIXTURES).unwrap().map(|e| e.unwrap().path()).collect();
    paths.sort();
    assert!(paths.len() >= 8, "fetch the fixtures first: npm run fetch-mainnet-nfts");

    let mut standards = Vec::new();
    for (i, path) in paths.iter().enumerate() {
        let fixture = load(&mut pilot.svm, path);
        let nft = hand_to(&mut pilot.svm, &fixture, &alice.pubkey());
        assert_eq!(read_metadata(&pilot.svm, &nft.metadata).mint, fixture.mint, "{}", fixture.label);
        let size_before = collection_size(&pilot.svm, &fixture.collection_metadata);
        let paid_before = pilot.balance(&alice.pubkey());

        pilot.permit(&nft.mint, &alice.pubkey(), 7).unwrap();
        let units = pilot
            .retire_nft(&alice, &nft)
            .unwrap_or_else(|e| panic!("{} ({}) was not retired:\n{e}", fixture.label, fixture.standard));

        assert_eq!(token_supply(&pilot.svm, &nft.mint), 0, "{}", fixture.label);
        assert!(!exists(&pilot.svm, &nft.token), "{}: token account left", fixture.label);
        assert!(!exists(&pilot.svm, &nft.edition), "{}: edition left", fixture.label);
        if let Some(record) = nft.token_record {
            assert!(!exists(&pilot.svm, &record), "{}: token record left", fixture.label);
        }
        let metadata = pilot.svm.get_account(&nft.metadata);
        assert!(
            metadata.is_none_or(|a| a.lamports == 0 || a.data.first().is_none_or(|k| *k == 0)),
            "{}: metadata not burned",
            fixture.label
        );
        let size_after = collection_size(&pilot.svm, &fixture.collection_metadata);
        assert_eq!(size_after, size_before.map(|s| s - 1), "{}: collection size", fixture.label);
        assert_eq!(pilot.balance(&alice.pubkey()), paid_before + 7, "{}", fixture.label);
        let receipt: RetirementReceipt = read(&pilot.svm, &receipt_address(&nft.mint));
        assert_eq!((receipt.method, receipt.amount, receipt.sequence), (METHOD_TOKEN_METADATA_BURN, 1, i as u64 + 1));

        let sized = size_before.map_or("unsized".to_string(), |s| format!("sized {s}"));
        println!("{:<22} {:<24} collection {:<12} {units} CU", fixture.label, fixture.standard, sized);
        standards.push(fixture.standard);
    }
    for standard in ["NonFungible", "ProgrammableNonFungible", "none recorded"] {
        assert!(standards.iter().any(|s| s == standard), "no fixture with token standard {standard}");
    }
}

/// The five real pNFTs name Metaplex's rule set (copied from mainnet). Each is staked the way a
/// wallet stakes one: its owner approves a staking delegate, which Token Metadata checks against
/// that rule set through Token Auth Rules, and the delegate locks it. While it is locked, intake
/// is refused with nothing changed (`LockedToken`, 0x9b); once the delegate unlocks it, the same
/// permit retires it completely.
#[test]
fn real_pnfts_staked_under_their_rule_set_retire_once_unlocked() {
    let mut pilot = Pilot::activated(1_000);
    let alice = pilot.user();
    let staker = pilot.user();
    let rule_set = load_mainnet_account(&mut pilot.svm, "rule-set-metaplex-foundation");
    let mut paths: Vec<_> = std::fs::read_dir(FIXTURES).unwrap().map(|e| e.unwrap().path()).collect();
    paths.sort();

    let mut staked = 0;
    for path in &paths {
        let fixture = load(&mut pilot.svm, path);
        if fixture.standard != "ProgrammableNonFungible" {
            continue;
        }
        let label = fixture.label.clone();
        let nft = hand_to(&mut pilot.svm, &fixture, &alice.pubkey());
        let named = match read_metadata(&pilot.svm, &nft.metadata).programmable_config {
            Some(ProgrammableConfig::V1 { rule_set }) => rule_set,
            None => None,
        };
        assert_eq!(named, Some(rule_set), "{label}: the rule set its metadata names");
        pilot.permit(&nft.mint, &alice.pubkey(), 7).unwrap();

        let approve = DelegateStakingV1Builder::new()
            .delegate(staker.pubkey())
            .metadata(nft.metadata)
            .master_edition(Some(nft.edition))
            .token_record(nft.token_record)
            .mint(nft.mint)
            .token(nft.token)
            .authority(alice.pubkey())
            .payer(alice.pubkey())
            .sysvar_instructions(sysvar::instructions::ID)
            .spl_token_program(Some(spl_token::ID))
            .authorization_rules_program(Some(TOKEN_AUTH_RULES))
            .authorization_rules(Some(rule_set))
            .amount(1)
            .instruction();
        send(&mut pilot.svm, &[approve], &[&alice]).unwrap_or_else(|e| panic!("{label}: delegate\n{e}"));
        macro_rules! toggle {
            ($builder:ident) => {
                $builder::new()
                    .authority(staker.pubkey())
                    .token_owner(Some(alice.pubkey()))
                    .token(nft.token)
                    .mint(nft.mint)
                    .metadata(nft.metadata)
                    .edition(Some(nft.edition))
                    .token_record(nft.token_record)
                    .payer(staker.pubkey())
                    .sysvar_instructions(sysvar::instructions::ID)
                    .spl_token_program(Some(spl_token::ID))
                    .authorization_rules_program(Some(TOKEN_AUTH_RULES))
                    .authorization_rules(Some(rule_set))
                    .instruction()
            };
        }
        send(&mut pilot.svm, &[toggle!(LockV1Builder)], &[&staker]).unwrap_or_else(|e| panic!("{label}: lock\n{e}"));
        let record = TokenRecord::from_bytes(&pilot.svm.get_account(&nft.token_record.unwrap()).unwrap().data).unwrap();
        assert_eq!((record.state, record.delegate), (TokenState::Locked, Some(staker.pubkey())), "{label}");
        assert!(record.rule_set_revision.is_some(), "{label}: Token Metadata recorded the rule set revision");

        let before = snapshot(&pilot);
        expect_error(pilot.retire_nft(&alice, &nft), "custom program error: 0x9b");
        assert_eq!(snapshot(&pilot), before, "{label}");
        assert_eq!(token_supply(&pilot.svm, &nft.mint), 1, "{label}");

        send(&mut pilot.svm, &[toggle!(UnlockV1Builder)], &[&staker]).unwrap_or_else(|e| panic!("{label}: unlock\n{e}"));
        pilot.retire_nft(&alice, &nft).unwrap_or_else(|e| panic!("{label}, unlocked:\n{e}"));
        assert_eq!(token_supply(&pilot.svm, &nft.mint), 0, "{label}");
        assert!(!exists(&pilot.svm, &nft.token) && !exists(&pilot.svm, &nft.edition), "{label}");
        assert!(!exists(&pilot.svm, &nft.token_record.unwrap()), "{label}: token record left");
        println!("{label:<22} staked under rule set revision {:?}: refused while locked, retired once unlocked", record.rule_set_revision);
        staked += 1;
    }
    assert_eq!(staked, 5, "five pNFT fixtures");
}

/// Borsh layout of Token Metadata's original `MasterEditionV1` (key 2): supply, max supply, the
/// printing mint and the one-time printing authorization mint, zero-padded to the 282 bytes Token
/// Metadata allocated for every master edition.
fn master_edition_v1(supply: u64, max_supply: Option<u64>, printing_mint: &Pubkey, authorization_mint: &Pubkey) -> Vec<u8> {
    let mut data = vec![MetadataKey::MasterEditionV1 as u8];
    data.extend_from_slice(&supply.to_le_bytes());
    match max_supply {
        Some(max) => {
            data.push(1);
            data.extend_from_slice(&max.to_le_bytes());
        }
        None => data.push(0),
    }
    data.extend_from_slice(printing_mint.as_ref());
    data.extend_from_slice(authorization_mint.as_ref());
    data.resize(282, 0);
    data
}

/// An empty SPL mint whose mint authority is `authority`, as each V1 printing mint's was.
fn empty_mint(svm: &mut LiteSVM, authority: &Pubkey) -> Pubkey {
    let address = Pubkey::new_unique();
    let mint = spl_token::state::Mint {
        mint_authority: COption::Some(*authority),
        supply: 0,
        decimals: 0,
        is_initialized: true,
        freeze_authority: COption::None,
    };
    let mut data = vec![0; spl_token::state::Mint::LEN];
    mint.pack_into_slice(&mut data);
    let lamports = svm.minimum_balance_for_rent_exemption(data.len());
    svm.set_account(address, Account { lamports, data, owner: spl_token::ID, executable: false, rent_epoch: 0 }).unwrap();
    address
}

fn set_supply(svm: &mut LiteSVM, mint: &Pubkey, supply: u64) {
    let mut account = svm.get_account(mint).unwrap();
    let mut state = spl_token::state::Mint::unpack(&account.data).unwrap();
    state.supply = supply;
    state.pack_into_slice(&mut account.data);
    svm.set_account(*mint, account).unwrap();
}

fn edition_key(svm: &LiteSVM, nft: &TmNft) -> u8 {
    svm.get_account(&nft.edition).unwrap().data[0]
}

/// Spec §4.7 accepts a master edition under either key: `MasterEditionV2`, or the original
/// `MasterEditionV1` of early 2021, which came with two printing mints. None of the copied NFTs
/// still has a V1 edition, so this test rewrites the master edition of each copied
/// non-programmable NFT into the V1 layout: the same supply and max supply, and two empty printing
/// mints whose authority is the edition, as V1 had.
///
/// - With a recorded token standard (SolPunks, Thugbirdz), Token Metadata burns it as it is.
/// - With none (Degenerate Ape; NFTs minted before Token Metadata recorded token standards have
///   none unless their update authority set one), Token Metadata cannot tell what it is
///   (`CouldNotDetermineTokenStandard`, 0x6b), so intake is refused with nothing changed.
///   Token Metadata's `ConvertMasterEditionV1ToV2` needs no signature and works while both
///   printing mints have no supply. Sent before the intake in the same transaction, as the client
///   does, it lets the NFT retire completely; if the intake fails, the conversion is undone with
///   it. While either printing mint has supply, the conversion fails (0x45, 0x46), and so does
///   the update authority's `SetTokenStandard` (0x6b): no one can retire such an NFT until those
///   printing tokens are burned.
#[test]
fn nfts_with_a_v1_master_edition_retire_directly_or_once_converted() {
    let mut pilot = Pilot::activated(1_000);
    let alice = pilot.user();
    let stranger = pilot.user();
    let mut paths: Vec<_> = std::fs::read_dir(FIXTURES).unwrap().map(|e| e.unwrap().path()).collect();
    paths.sort();

    let mut cases = Vec::new();
    for path in &paths {
        let fixture = load(&mut pilot.svm, path);
        if fixture.standard == "ProgrammableNonFungible" {
            continue;
        }
        let label = fixture.label.clone();
        let nft = hand_to(&mut pilot.svm, &fixture, &alice.pubkey());
        let v2 = MasterEdition::from_bytes(&pilot.svm.get_account(&nft.edition).unwrap().data).unwrap();
        let printing = empty_mint(&mut pilot.svm, &nft.edition);
        let authorization = empty_mint(&mut pilot.svm, &nft.edition);
        let data = master_edition_v1(v2.supply, v2.max_supply, &printing, &authorization);
        let lamports = pilot.svm.minimum_balance_for_rent_exemption(data.len());
        pilot.svm.set_account(nft.edition, Account { lamports, data, owner: mpl_token_metadata::ID, executable: false, rent_epoch: 0 }).unwrap();
        assert_eq!(edition_key(&pilot.svm, &nft), MetadataKey::MasterEditionV1 as u8);
        let size_before = collection_size(&pilot.svm, &fixture.collection_metadata);
        let paid_before = pilot.balance(&alice.pubkey());
        pilot.permit(&nft.mint, &alice.pubkey(), 7).unwrap();
        let retire = retire_nft_ix(&alice.pubkey(), &pilot.p, &nft, &pilot.mint);

        let (route, units) = if fixture.standard == "none recorded" {
            let before = snapshot(&pilot);
            expect_error(pilot.retire_nft(&alice, &nft), "custom program error: 0x6b");
            assert_eq!(snapshot(&pilot), before, "{label}");

            let convert = ConvertMasterEditionV1ToV2Builder::new()
                .master_edition(nft.edition)
                .one_time_auth(authorization)
                .printing_mint(printing)
                .instruction();
            assert!(convert.accounts.iter().all(|a| !a.is_signer), "the conversion needs no signature");

            // With printing tokens out, neither a stranger's conversion nor the update authority's
            // SetTokenStandard works.
            for (mint, code) in [(printing, "custom program error: 0x45"), (authorization, "custom program error: 0x46")] {
                set_supply(&mut pilot.svm, &mint, 1);
                expect_error(send(&mut pilot.svm, &[convert.clone()], &[&stranger]), code);
                set_supply(&mut pilot.svm, &mint, 0);
            }
            let update_authority = pilot.user();
            let metadata = pilot.svm.get_account(&nft.metadata).unwrap();
            let mut ours = metadata.clone();
            ours.data[1..33].copy_from_slice(update_authority.pubkey().as_ref());
            pilot.svm.set_account(nft.metadata, ours).unwrap();
            let set_standard = SetTokenStandardBuilder::new()
                .metadata(nft.metadata)
                .update_authority(update_authority.pubkey())
                .mint(nft.mint)
                .edition(Some(nft.edition))
                .instruction();
            expect_error(send(&mut pilot.svm, &[set_standard], &[&update_authority]), "custom program error: 0x6b");
            pilot.svm.set_account(nft.metadata, metadata).unwrap();

            // A failed intake undoes the conversion sent with it.
            pilot.set_pause(true).unwrap();
            expect_error(send(&mut pilot.svm, &[convert.clone(), retire.clone()], &[&alice]), "IntakePaused");
            assert_eq!(edition_key(&pilot.svm, &nft), MetadataKey::MasterEditionV1 as u8, "{label}: conversion undone");
            pilot.set_pause(false).unwrap();

            let units = send(&mut pilot.svm, &[convert, retire], &[&alice])
                .unwrap_or_else(|e| panic!("{label}, converted in the intake transaction:\n{e}"));
            ("converted in the intake transaction", units)
        } else {
            let units = send(&mut pilot.svm, &[retire], &[&alice]).unwrap_or_else(|e| panic!("{label}:\n{e}"));
            ("burned as V1", units)
        };

        assert_eq!(token_supply(&pilot.svm, &nft.mint), 0, "{label}");
        assert!(!exists(&pilot.svm, &nft.token), "{label}: token account left");
        assert!(!exists(&pilot.svm, &nft.edition), "{label}: edition left");
        let metadata = pilot.svm.get_account(&nft.metadata);
        assert!(metadata.is_none_or(|a| a.lamports == 0 || a.data.first().is_none_or(|k| *k == 0)), "{label}: metadata");
        let size_after = collection_size(&pilot.svm, &fixture.collection_metadata);
        assert_eq!(size_after, size_before.map(|s| s - 1), "{label}: collection size");
        assert_eq!(pilot.balance(&alice.pubkey()), paid_before + 7, "{label}");
        let receipt: RetirementReceipt = read(&pilot.svm, &receipt_address(&nft.mint));
        assert_eq!((receipt.method, receipt.amount), (METHOD_TOKEN_METADATA_BURN, 1), "{label}");
        // The empty printing mints stay behind; their authority, the edition, no longer exists.
        assert!(exists(&pilot.svm, &printing) && exists(&pilot.svm, &authorization), "{label}");
        println!("{label:<22} {:<16} V1 edition, {route}: retired, {units} CU", fixture.standard);
        cases.push(fixture.standard);
    }
    assert!(cases.iter().any(|s| s == "none recorded") && cases.iter().any(|s| s == "NonFungible"), "{cases:?}");
}
