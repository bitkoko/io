//! Spec §4.8 on real mainnet mints: SPL Token mints copied byte for byte from mainnet
//! (`fixtures/mainnet-accounts/`, `npm run fetch-mainnet-accounts` in `client/`), and the mints of
//! the eight real NFTs in `fixtures/mainnet-nfts/`. The test gives a user of its own a token
//! account holding units of each mint, because the real holders' accounts cannot be signed for.

mod common;
use anchor_lang::solana_program::program_option::COption;
use anchor_lang::solana_program::program_pack::Pack;
use base64::Engine;
use common::*;
use solana_account::Account;
use spl_token::state::{Account as SplAccount, AccountState};

const NFT_FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/mainnet-nfts");

/// Gives `owner` an associated token account of `mint` holding `amount` units, in `state`. The
/// units come out of the copied supply, which is far larger in every case.
fn hand_to(svm: &mut LiteSVM, mint: &Pubkey, owner: &Pubkey, amount: u64, state: AccountState) -> Pubkey {
    let address = get_associated_token_address(owner, mint);
    let token = SplAccount {
        mint: *mint,
        owner: *owner,
        amount,
        delegate: COption::None,
        state,
        is_native: COption::None,
        delegated_amount: 0,
        close_authority: COption::None,
    };
    let mut data = vec![0; SplAccount::LEN];
    token.pack_into_slice(&mut data);
    let lamports = svm.minimum_balance_for_rent_exemption(data.len());
    svm.set_account(address, Account { lamports, data, owner: spl_token::ID, executable: false, rent_epoch: 0 }).unwrap();
    address
}

fn token_amount(svm: &LiteSVM, account: &Pubkey) -> Option<u64> {
    svm.get_account(account)
        .filter(|a| a.lamports > 0)
        .map(|a| SplAccount::unpack(&a.data).unwrap().amount)
}

/// Real mints in their real states: BONK and SAMO with supplies close to the u64 limit, USDC with
/// live mint and freeze authorities, COPE and MNGO from 2021. Each retires exactly the permit's
/// amount, confirmed from the copied supply: the whole balance (the account is closed) or a part
/// of it (the rest stays). The mint's decimals and authorities do not matter to intake, except
/// that a freeze authority can freeze the account: a frozen USDC account is refused with nothing
/// changed.
#[test]
fn real_mainnet_mints_retire_exactly_the_permit_amount() {
    let mut pilot = Pilot::activated(1_000);
    let alice = pilot.user();
    pilot.ensure_token_account(&alice);

    // (fixture, units held, units retired): whole balances and parts, up to 5 * 10^18 raw units.
    let cases: [(&str, u64, u64); 5] = [
        ("mint-bonk", 5_000_000_000_000_000_000, 5_000_000_000_000_000_000),
        ("mint-samo", 4_000_000_000_000_000_000, 1_234_567_890_123_456_789),
        ("mint-usdc", 250_000_000, 250_000_000),
        ("mint-cope", 1_000_000_000, 999_999_999),
        ("mint-mngo", 42_000_000, 42_000_000),
    ];
    let mut receipts = vec![];
    for (i, (label, held, amount)) in cases.into_iter().enumerate() {
        let mint = load_mainnet_account(&mut pilot.svm, label);
        let decoded: Mint = read(&pilot.svm, &mint);
        let source = hand_to(&mut pilot.svm, &mint, &alice.pubkey(), held, AccountState::Initialized);
        let supply_before = token_supply(&pilot.svm, &mint);
        let paid_before = pilot.balance(&alice.pubkey());

        pilot.token_permit(&mint, &alice.pubkey(), amount, 3).unwrap();
        let units = pilot
            .retire_tokens(&alice, &mint)
            .unwrap_or_else(|e| panic!("{label} was not retired:\n{e}"));

        assert_eq!(token_supply(&pilot.svm, &mint), supply_before - amount, "{label}: supply");
        let left = token_amount(&pilot.svm, &source);
        assert_eq!(left, (held > amount).then_some(held - amount), "{label}: what is left in the account");
        assert_eq!(pilot.balance(&alice.pubkey()), paid_before + 3, "{label}: reward");
        let permit = pilot.p.token_permit(&mint, &alice.pubkey());
        let receipt_key = token_receipt_address(&permit);
        let receipt: RetirementReceipt = read(&pilot.svm, &receipt_key);
        assert_eq!(
            (receipt.method, receipt.source_asset, receipt.amount, receipt.sequence),
            (METHOD_SPL_BURN, mint, amount, i as u64 + 1),
            "{label}"
        );
        receipts.push(receipt_key);
        println!(
            "{label:<10} decimals {}  mint authority {:<5} freeze authority {:<5} retired {amount} of {held}  {units} CU",
            decoded.decimals,
            decoded.mint_authority.is_some(),
            decoded.freeze_authority.is_some(),
        );
    }
    assert_eq!(pilot.bin().history_head, recompute_head(&pilot.svm, &receipts));

    // USDC's freeze authority can freeze a holder's account; intake then fails and nothing changes.
    let bob = pilot.user();
    let usdc = load_mainnet_account(&mut pilot.svm, "mint-usdc");
    let frozen = hand_to(&mut pilot.svm, &usdc, &bob.pubkey(), 7_000_000, AccountState::Frozen);
    pilot.token_permit(&usdc, &bob.pubkey(), 7_000_000, 3).unwrap();
    let (supply, before) = (token_supply(&pilot.svm, &usdc), snapshot(&pilot));
    expect_error(pilot.retire_tokens(&bob, &usdc), "Account is frozen");
    assert_eq!((token_supply(&pilot.svm, &usdc), token_amount(&pilot.svm, &frozen)), (supply, Some(7_000_000)));
    assert_eq!(snapshot(&pilot), before);
}

/// No token permit for a real Token-2022 mint (PYUSD, with extensions) or for the mint of any of
/// the eight real mainnet NFTs and pNFTs. Every one of those mints has its edition as mint
/// authority; the two oldest (SolPunks and Thugbirdz, 2021) have no freeze authority at all, so
/// the mint authority alone identifies them (§4.8).
#[test]
fn real_token_2022_and_nft_mints_get_no_token_permit() {
    let mut pilot = Pilot::activated(1_000);
    let alice = pilot.user();
    let before = snapshot(&pilot);

    let pyusd = load_mainnet_account(&mut pilot.svm, "mint-pyusd-token-2022");
    assert_eq!(pilot.svm.get_account(&pyusd).unwrap().data.len(), 866, "a Token-2022 mint with extensions");
    expect_error(pilot.token_permit(&pyusd, &alice.pubkey(), 1, 1), "AccountOwnedByWrongProgram");

    let mut paths: Vec<_> = std::fs::read_dir(NFT_FIXTURES).unwrap().map(|e| e.unwrap().path()).collect();
    paths.sort();
    assert!(paths.len() >= 8, "fetch the NFT fixtures first: npm run fetch-mainnet-nfts");
    for path in paths {
        let json: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let label = json["label"].as_str().unwrap();
        let account = &json["accounts"]["mint"];
        let data = base64::engine::general_purpose::STANDARD.decode(account["data"].as_str().unwrap()).unwrap();
        let mint: Pubkey = account["address"].as_str().unwrap().parse().unwrap();
        let lamports = pilot.svm.minimum_balance_for_rent_exemption(data.len());
        pilot.svm.set_account(mint, Account { lamports, data, owner: spl_token::ID, executable: false, rent_epoch: 0 }).unwrap();

        let decoded: Mint = read(&pilot.svm, &mint);
        let edition = MasterEdition::find_pda(&mint).0;
        assert_eq!(Option::<Pubkey>::from(decoded.mint_authority), Some(edition), "{label}");
        expect_error(pilot.token_permit(&mint, &alice.pubkey(), 1, 1), "NftNotRetirableAsTokens");
        let freeze = Option::<Pubkey>::from(decoded.freeze_authority);
        println!("{label:<22} mint authority = edition, freeze authority {}: refused", match freeze {
            Some(f) if f == edition => "= edition",
            Some(_) => "someone else",
            None => "none",
        });
    }
    assert_eq!(snapshot(&pilot), before);
}
