//! Intake adapters (spec §4.7 Token Metadata NFTs and pNFTs, §4.8 SPL tokens), run against the
//! real Token Metadata program dumped from mainnet. Each adapter gets the §7 treatment: happy
//! path with every balance checked, measured compute and size, atomic rollback after the burn,
//! and rejected substitutions that leave everything as it was.

mod common;
use anchor_spl::token_2022::spl_token_2022;
use common::*;
use mpl_token_metadata::instructions::CreateV1Builder as TmCreateV1Builder;

const TOKEN_METADATA_SUCCESS: &str = "Program metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s success";
const TOKEN_SUCCESS: &str = "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success";

fn lamports(svm: &LiteSVM, address: &Pubkey) -> u64 {
    svm.get_account(address).map_or(0, |a| a.lamports)
}

/// True while the NFT is fully intact: supply 1, held by `nft.owner`, metadata and edition live.
fn nft_intact(svm: &LiteSVM, nft: &TmNft) -> bool {
    token_supply(svm, &nft.mint) == 1
        && read::<TokenAccount>(svm, &nft.token).amount == 1
        && exists(svm, &nft.metadata)
        && exists(svm, &nft.edition)
}

/// Token Metadata closes a burned NFT's metadata, unless it holds uncollected protocol fees: then
/// it keeps only the fees and resets the account to its `Uninitialized` key (0).
fn metadata_burned(svm: &LiteSVM, address: &Pubkey) -> bool {
    svm.get_account(address)
        .is_none_or(|a| a.lamports == 0 || a.data.first().is_none_or(|k| *k == 0))
}

/// Raw units in `owner`'s associated account of `mint`, or None if it is closed.
fn token_balance(svm: &LiteSVM, owner: &Pubkey, mint: &Pubkey) -> Option<u64> {
    let ata = get_associated_token_address(owner, mint);
    exists(svm, &ata).then(|| read::<TokenAccount>(svm, &ata).amount)
}

// ---------------------------------------------------------------------------------------------
// §4.7 Token Metadata NFTs and pNFTs
// ---------------------------------------------------------------------------------------------

/// An NFT, a pNFT and a Core asset retired into one Bin: each pays its permit's reward, destroys
/// the source, refunds the source's rent to the owner, and extends one shared history chain.
#[test]
fn nfts_pnfts_and_core_assets_share_one_campaign_and_history() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let nft = pilot.permitted_tm(&alice.pubkey(), TmSpec::nft(), 10);
    let pnft = pilot.permitted_tm(&alice.pubkey(), TmSpec::pnft(), 15);
    let core = pilot.permitted_junk(&alice.pubkey(), 5);
    assert_eq!(read_metadata(&pilot.svm, &pnft.metadata).token_standard, Some(TokenStandard::ProgrammableNonFungible));
    assert!(exists(&pilot.svm, &pnft.token_record.unwrap()));

    // The first intake also creates alice's reward token account; measure the second, the pNFT,
    // as the common case and report both.
    let nft_ix = retire_nft_ix(&alice.pubkey(), &pilot.p, &nft, &pilot.mint);
    let nft_size = tx_size(&pilot.svm, &[nft_ix.clone()], &[&alice]);
    let sol_before = lamports(&pilot.svm, &alice.pubkey());
    let cu_nft = send(&mut pilot.svm, &[nft_ix], &[&alice]).unwrap();
    let nft_net = lamports(&pilot.svm, &alice.pubkey()) as i64 - sol_before as i64;

    let pnft_ix = retire_nft_ix(&alice.pubkey(), &pilot.p, &pnft, &pilot.mint);
    let pnft_size = tx_size(&pilot.svm, &[pnft_ix.clone()], &[&alice]);
    let sol_before = lamports(&pilot.svm, &alice.pubkey());
    let cu_pnft = send(&mut pilot.svm, &[pnft_ix], &[&alice]).unwrap();
    let pnft_net = lamports(&pilot.svm, &alice.pubkey()) as i64 - sol_before as i64;

    pilot.retire(&alice, &core).unwrap();

    for (asset, reward) in [(&nft, 10), (&pnft, 15)] {
        assert_eq!(token_supply(&pilot.svm, &asset.mint), 0, "no supply left");
        for (name, address) in [("token account", asset.token), ("master edition", asset.edition)] {
            assert!(!exists(&pilot.svm, &address), "{name} closed");
        }
        assert!(metadata_burned(&pilot.svm, &asset.metadata), "metadata closed or reset");
        let fees_left = lamports(&pilot.svm, &asset.metadata);
        println!("metadata after burn: {fees_left} lamports of uncollected Token Metadata fees left in it");
        if let Some(record) = asset.token_record {
            assert!(!exists(&pilot.svm, &record), "token record closed");
        }
        let permit: Permit = read(&pilot.svm, &pilot.p.permit(&asset.mint));
        assert!(permit.used);
        let receipt: RetirementReceipt = read(&pilot.svm, &receipt_address(&asset.mint));
        assert_eq!(
            (receipt.method, receipt.amount, receipt.source_asset, receipt.permit, receipt.reward, receipt.owner),
            (METHOD_TOKEN_METADATA_BURN, 1, asset.mint, pilot.p.permit(&asset.mint), reward, alice.pubkey())
        );
    }
    let core_receipt: RetirementReceipt = read(&pilot.svm, &receipt_address(&core));
    assert_eq!((core_receipt.method, core_receipt.amount), (METHOD_CORE_BURN, 1));

    assert_eq!(pilot.balance(&alice.pubkey()), 30);
    let campaign = pilot.campaign();
    assert_eq!((campaign.unallocated, campaign.paid), (70, 30));
    assert_eq!(pilot.reserve_balance(), 70);
    let receipts = [receipt_address(&nft.mint), receipt_address(&pnft.mint), receipt_address(&core)];
    let bin = pilot.bin();
    assert_eq!(bin.receipt_count, 3);
    assert_eq!(bin.history_head, recompute_head(&pilot.svm, &receipts), "one chain across methods");

    // Burning a Token Metadata NFT refunds its token, metadata and edition rent to the owner,
    // which outweighs the receipt's rent.
    assert!(pnft_net > 0, "pNFT intake should leave the owner with more SOL, got {pnft_net}");
    for (name, cu, size, net) in [("NFT (creates reward account)", cu_nft, nft_size, nft_net), ("pNFT", cu_pnft, pnft_size, pnft_net)] {
        assert!(size <= PACKET_DATA_SIZE);
        println!("retire_metadata_nft_and_reward, {name}: {cu} compute units, {size} of {PACKET_DATA_SIZE} bytes, owner SOL change {net} lamports");
    }
}

/// A verified member of a sized collection: the collection metadata must be passed, and Token
/// Metadata decrements the collection's size.
#[test]
fn a_verified_collection_member_needs_its_collection_and_shrinks_it() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let admin = pilot.admin.insecure_clone();
    let parent_spec = TmSpec { collection_details: Some(CollectionDetails::V1 { size: 0 }), ..TmSpec::nft() };
    let parent = pilot.tm(&admin.pubkey(), parent_spec);
    let mut member = pilot.permitted_tm(&alice.pubkey(), TmSpec { collection: Some(parent.mint), ..TmSpec::nft() }, 10);
    verify_collection(&mut pilot.svm, &admin, &mut member, &parent.mint);
    let size = |pilot: &Pilot| match read_metadata(&pilot.svm, &parent.metadata).collection_details {
        Some(CollectionDetails::V1 { size }) => size,
        other => panic!("unexpected collection details {other:?}"),
    };
    assert_eq!(size(&pilot), 1);

    // Without the collection metadata, Token Metadata refuses, and nothing changes.
    let before = snapshot(&pilot);
    let mut accounts = retire_nft_accounts(&alice.pubkey(), &pilot.p, &member, &pilot.mint);
    accounts.collection_metadata = None;
    expect_error(send(&mut pilot.svm, &[retire_nft_ix_with(accounts)], &[&alice]), "Missing collection metadata");
    assert_eq!(snapshot(&pilot), before);
    assert!(nft_intact(&pilot.svm, &member));

    // Another collection's metadata is refused too.
    let other_parent = pilot.tm(&admin.pubkey(), TmSpec { collection_details: Some(CollectionDetails::V1 { size: 0 }), ..TmSpec::nft() });
    let mut accounts = retire_nft_accounts(&alice.pubkey(), &pilot.p, &member, &pilot.mint);
    accounts.collection_metadata = Some(other_parent.metadata);
    expect_error(send(&mut pilot.svm, &[retire_nft_ix_with(accounts)], &[&alice]), "not a member of the specified collection");
    assert_eq!(snapshot(&pilot), before);

    pilot.retire_nft(&alice, &member).unwrap();
    assert_eq!(size(&pilot), 0, "Token Metadata decremented the sized collection");
    assert_eq!(pilot.balance(&alice.pubkey()), 10);
}

/// §7 item 2 for Token Metadata: running out of compute after Token Metadata reported the burn
/// rolls back the burn, the account closures, the payout and the accounting.
#[test]
fn a_failure_after_the_token_metadata_burn_rolls_back_the_whole_intake() {
    for spec in [TmSpec::nft(), TmSpec::pnft()] {
        let mut pilot = Pilot::activated(100);
        let alice = pilot.user();
        pilot.ensure_token_account(&alice);
        let nft = pilot.permitted_tm(&alice.pubkey(), spec, 10);
        let before = snapshot(&pilot);

        let ix = retire_nft_ix(&alice.pubkey(), &pilot.p, &nft, &pilot.mint);
        let units = fail_after(&mut pilot.svm, &ix, &alice, TOKEN_METADATA_SUCCESS);
        println!("Token Metadata intake ran out of compute at {units} units, after the burn");

        assert_eq!(snapshot(&pilot), before);
        assert!(nft_intact(&pilot.svm, &nft), "the burn and closures were rolled back");
        assert!(!read::<Permit>(&pilot.svm, &pilot.p.permit(&nft.mint)).used);
        assert!(!exists(&pilot.svm, &receipt_address(&nft.mint)));
        // The same intake then succeeds in full.
        pilot.retire_nft(&alice, &nft).unwrap();
        assert_eq!(pilot.balance(&alice.pubkey()), 10);
    }
}

/// §7 item 4 for Token Metadata: the wrong signer or holder, and every substituted account.
#[test]
fn token_metadata_intake_rejects_wrong_owners_and_substituted_accounts() {
    let mut pilot = Pilot::activated(100);
    let (alice, bob) = (pilot.user(), pilot.user());
    let nft = pilot.permitted_tm(&alice.pubkey(), TmSpec::nft(), 10);
    let other = pilot.permitted_tm(&alice.pubkey(), TmSpec::nft(), 10);
    let pnft = pilot.permitted_tm(&alice.pubkey(), TmSpec::pnft(), 10);
    let other_pnft = pilot.tm(&alice.pubkey(), TmSpec::pnft());
    let bobs = pilot.tm(&bob.pubkey(), TmSpec::nft());
    let before = snapshot(&pilot);
    let base = || retire_nft_accounts(&alice.pubkey(), &pilot.p, &nft, &pilot.mint);
    let random = Pubkey::new_unique();

    // Bob signs alice's permit for alice's NFT.
    expect_error(
        send(&mut pilot.svm, &[retire_nft_ix(&bob.pubkey(), &pilot.p, &nft, &pilot.mint)], &[&bob]),
        "WrongAssetOwner",
    );
    let cases: Vec<(&str, accounts::RetireMetadataNftAndReward, &str)> = vec![
        ("someone else's token account", accounts::RetireMetadataNftAndReward { nft_token: bobs.token, ..base() }, "WrongAssetOwner"),
        ("another NFT's metadata", accounts::RetireMetadataNftAndReward { metadata: other.metadata, ..base() }, "NotMetadataNft"),
        ("another NFT's edition", accounts::RetireMetadataNftAndReward { edition: other.edition, ..base() }, "NotMetadataNft"),
        ("an account that is not metadata", accounts::RetireMetadataNftAndReward { metadata: random, ..base() }, "NotMetadataNft"),
        ("another NFT's permit", accounts::RetireMetadataNftAndReward { permit: pilot.p.permit(&other.mint), ..base() }, "ConstraintSeeds"),
        ("another NFT's receipt", accounts::RetireMetadataNftAndReward { receipt: receipt_address(&other.mint), ..base() }, "ConstraintSeeds"),
        ("a fake Token Metadata program", accounts::RetireMetadataNftAndReward { token_metadata_program: random, ..base() }, "ConstraintAddress"),
        ("a fake instructions sysvar", accounts::RetireMetadataNftAndReward { sysvar_instructions: random, ..base() }, "ConstraintAddress"),
        ("the reserve as payout account", accounts::RetireMetadataNftAndReward { owner_token: pilot.p.reserve(&pilot.mint), ..base() }, "ConstraintTokenOwner"),
    ];
    for (name, accounts, code) in cases {
        let result = send(&mut pilot.svm, &[retire_nft_ix_with(accounts)], &[&alice]);
        expect_error(result, code);
        assert_eq!(snapshot(&pilot), before, "{name} changed the state");
        assert!(nft_intact(&pilot.svm, &nft), "{name} touched the NFT");
    }
    // Bob cannot use his own key with alice's permit for bob's NFT: there is no permit for it.
    expect_error(pilot.retire_nft(&bob, &bobs), "AccountNotInitialized");

    // A pNFT with another pNFT's token record: Token Metadata refuses with error 187,
    // InvalidTokenRecord, which it does not log by name.
    let mut accounts = retire_nft_accounts(&alice.pubkey(), &pilot.p, &pnft, &pilot.mint);
    accounts.token_record = other_pnft.token_record;
    expect_error(send(&mut pilot.svm, &[retire_nft_ix_with(accounts)], &[&alice]), "custom program error: 0xbb");
    // A pNFT without its token record: Token Metadata refuses.
    let mut accounts = retire_nft_accounts(&alice.pubkey(), &pilot.p, &pnft, &pilot.mint);
    accounts.token_record = None;
    expect_error(send(&mut pilot.svm, &[retire_nft_ix_with(accounts)], &[&alice]), "Missing token record");
    assert_eq!(snapshot(&pilot), before);
    assert!(nft_intact(&pilot.svm, &pnft));

    // Alice gave the NFT away after her permit: she no longer holds it, and bob has no permit.
    let give = [
        spl_associated_token_account::instruction::create_associated_token_account_idempotent(&alice.pubkey(), &bob.pubkey(), &nft.mint, &spl_token::ID),
        spl_token::instruction::transfer(&spl_token::ID, &nft.token, &get_associated_token_address(&bob.pubkey(), &nft.mint), &alice.pubkey(), &[], 1).unwrap(),
    ];
    send(&mut pilot.svm, &give, &[&alice]).unwrap();
    expect_error(pilot.retire_nft(&alice, &nft), "WrongAssetOwner");
    let held_by_bob = TmNft { owner: bob.pubkey(), token: get_associated_token_address(&bob.pubkey(), &nft.mint), ..nft };
    expect_error(pilot.retire_nft(&bob, &held_by_bob), "WrongAssetOwner");
    assert_eq!(snapshot(&pilot), before);
}

/// §4.7 profile: only one-of-one NFTs with a master edition. Print editions, fungible Token
/// Metadata assets and a master edition with live prints are refused; an NFT is retired once.
#[test]
fn token_metadata_intake_accepts_only_master_edition_nfts_once() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let admin = pilot.admin.insecure_clone();
    let before = snapshot(&pilot);

    // A master edition that allows prints, held by alice, and one print of it.
    let master = pilot.permitted_tm(&alice.pubkey(), TmSpec { print_supply: Some(PrintSupply::Limited(5)), ..TmSpec::nft() }, 10);
    let print = print_edition(&mut pilot.svm, &admin, &alice, &master);
    pilot.permit(&print.mint, &alice.pubkey(), 10).unwrap();
    expect_error(pilot.retire_nft(&alice, &print), "NotMetadataNft");
    // The master now has a live print; Token Metadata will not burn it.
    expect_error(pilot.retire_nft(&alice, &master), "has existing prints");

    // A fungible Token Metadata asset with supply 1 and 0 decimals, but no master edition.
    let fungible = pilot.tm(&alice.pubkey(), TmSpec { standard: TokenStandard::FungibleAsset, print_supply: None, ..TmSpec::nft() });
    pilot.permit(&fungible.mint, &alice.pubkey(), 10).unwrap();
    expect_error(pilot.retire_nft(&alice, &fungible), "NotMetadataNft");
    assert_eq!(snapshot(&pilot), before);

    // A normal NFT is retired once. Its token account is gone; recreated, it is empty, and the
    // receipt for the mint already exists.
    let nft = pilot.permitted_tm(&alice.pubkey(), TmSpec::nft(), 10);
    pilot.retire_nft(&alice, &nft).unwrap();
    let after = snapshot(&pilot);
    expect_error(pilot.retire_nft(&alice, &nft), "AccountNotInitialized");
    let recreate = spl_associated_token_account::instruction::create_associated_token_account(&alice.pubkey(), &alice.pubkey(), &nft.mint, &spl_token::ID);
    send(&mut pilot.svm, &[recreate], &[&alice]).unwrap();
    expect_error(pilot.retire_nft(&alice, &nft), "already in use");
    assert_eq!(snapshot(&pilot), after);
}

// ---------------------------------------------------------------------------------------------
// §4.8 SPL tokens
// ---------------------------------------------------------------------------------------------

/// Burning the whole balance closes the account and refunds its rent; burning part leaves the
/// rest. Each burn is exactly the permit's amount, confirmed by the mint's supply.
#[test]
fn spl_intake_burns_exactly_the_permit_amount() {
    let mut pilot = Pilot::activated(100);
    let (alice, bob) = (pilot.user(), pilot.user());
    let whole = pilot.permitted_tokens(&alice.pubkey(), 5_000_000, 5_000_000, 12);
    let part = pilot.permitted_tokens(&bob.pubkey(), 9_000_000, 2_500_000, 8);

    let ix = retire_tokens_ix(&alice.pubkey(), &pilot.p, &whole, &pilot.mint);
    let size = tx_size(&pilot.svm, &[ix.clone()], &[&alice]);
    let sol_before = lamports(&pilot.svm, &alice.pubkey());
    let cu_first = send(&mut pilot.svm, &[ix], &[&alice]).unwrap();
    let net_first = lamports(&pilot.svm, &alice.pubkey()) as i64 - sol_before as i64;
    pilot.ensure_token_account(&bob);
    let sol_before = lamports(&pilot.svm, &bob.pubkey());
    let cu_part = pilot.retire_tokens(&bob, &part).unwrap();
    let net_part = lamports(&pilot.svm, &bob.pubkey()) as i64 - sol_before as i64;

    assert_eq!(token_supply(&pilot.svm, &whole), 0);
    assert_eq!(token_balance(&pilot.svm, &alice.pubkey(), &whole), None, "emptied account closed");
    assert_eq!(token_supply(&pilot.svm, &part), 6_500_000);
    assert_eq!(token_balance(&pilot.svm, &bob.pubkey(), &part), Some(6_500_000), "the rest stays");
    assert_eq!((pilot.balance(&alice.pubkey()), pilot.balance(&bob.pubkey())), (12, 8));
    let campaign = pilot.campaign();
    assert_eq!((campaign.unallocated, campaign.paid), (80, 20));

    let mut receipts = vec![];
    for (owner, junk, amount, reward) in [(&alice, whole, 5_000_000, 12), (&bob, part, 2_500_000, 8)] {
        let permit_address = pilot.p.token_permit(&junk, &owner.pubkey());
        let permit: TokenPermit = read(&pilot.svm, &permit_address);
        assert!(permit.used);
        let receipt_key = token_receipt_address(&permit_address);
        let receipt: RetirementReceipt = read(&pilot.svm, &receipt_key);
        assert_eq!(
            (receipt.method, receipt.amount, receipt.source_asset, receipt.permit, receipt.reward, receipt.owner),
            (METHOD_SPL_BURN, amount, junk, permit_address, reward, owner.pubkey())
        );
        receipts.push(receipt_key);
    }
    assert_eq!(pilot.bin().history_head, recompute_head(&pilot.svm, &receipts));

    assert!(size <= PACKET_DATA_SIZE);
    println!("retire_tokens_and_reward, whole balance (creates reward account): {cu_first} compute units, {size} of {PACKET_DATA_SIZE} bytes, owner SOL change {net_first} lamports");
    println!("retire_tokens_and_reward, part of balance: {cu_part} compute units, owner SOL change {net_part} lamports");
}

/// Nobody but the owner can block an SPL intake: dust sent after the permit, or a close
/// authority set to another wallet, only stop the account from being closed.
#[test]
fn dust_or_a_foreign_close_authority_cannot_block_spl_intake() {
    let mut pilot = Pilot::activated(100);
    let (alice, bob, mallory) = (pilot.user(), pilot.user(), pilot.user());
    let junk = pilot.permitted_tokens(&alice.pubkey(), 1_000, 1_000, 5);
    // Mallory gets some of the same token and sends alice dust after the permit.
    let admin = pilot.admin.insecure_clone();
    let mint_to_mallory = [
        spl_associated_token_account::instruction::create_associated_token_account(&admin.pubkey(), &mallory.pubkey(), &junk, &spl_token::ID),
        spl_token::instruction::mint_to(&spl_token::ID, &junk, &get_associated_token_address(&mallory.pubkey(), &junk), &admin.pubkey(), &[], 10).unwrap(),
    ];
    send(&mut pilot.svm, &mint_to_mallory, &[&admin]).unwrap();
    let dust = spl_token::instruction::transfer(
        &spl_token::ID,
        &get_associated_token_address(&mallory.pubkey(), &junk),
        &get_associated_token_address(&alice.pubkey(), &junk),
        &mallory.pubkey(),
        &[],
        3,
    )
    .unwrap();
    send(&mut pilot.svm, &[dust], &[&mallory]).unwrap();
    pilot.retire_tokens(&alice, &junk).unwrap();
    assert_eq!(token_balance(&pilot.svm, &alice.pubkey(), &junk), Some(3), "the dust stays, the account stays open");
    assert_eq!(pilot.balance(&alice.pubkey()), 5);

    // Bob made another wallet the close authority of his account: the burn still pays.
    let junk = pilot.permitted_tokens(&bob.pubkey(), 1_000, 1_000, 5);
    let bob_account = get_associated_token_address(&bob.pubkey(), &junk);
    let set_close = spl_token::instruction::set_authority(
        &spl_token::ID,
        &bob_account,
        Some(&mallory.pubkey()),
        spl_token::instruction::AuthorityType::CloseAccount,
        &bob.pubkey(),
        &[],
    )
    .unwrap();
    send(&mut pilot.svm, &[set_close], &[&bob]).unwrap();
    pilot.retire_tokens(&bob, &junk).unwrap();
    assert_eq!(token_balance(&pilot.svm, &bob.pubkey(), &junk), Some(0), "left open, empty");
    assert_eq!(token_supply(&pilot.svm, &junk), 0);
    assert_eq!(pilot.balance(&bob.pubkey()), 5);
}

/// §7 item 2 for SPL tokens: running out of compute after the burn rolls everything back.
#[test]
fn a_failure_after_the_spl_burn_rolls_back_the_whole_intake() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    // The reward account exists already, so the Token program's first success is the burn.
    pilot.ensure_token_account(&alice);
    let junk = pilot.permitted_tokens(&alice.pubkey(), 1_000, 1_000, 10);
    let before = snapshot(&pilot);

    let ix = retire_tokens_ix(&alice.pubkey(), &pilot.p, &junk, &pilot.mint);
    let units = fail_after(&mut pilot.svm, &ix, &alice, TOKEN_SUCCESS);
    println!("SPL intake ran out of compute at {units} units, after the burn");

    assert_eq!(snapshot(&pilot), before);
    assert_eq!(token_supply(&pilot.svm, &junk), 1_000, "the burn was rolled back");
    assert_eq!(token_balance(&pilot.svm, &alice.pubkey(), &junk), Some(1_000));
    let permit = pilot.p.token_permit(&junk, &alice.pubkey());
    assert!(!read::<TokenPermit>(&pilot.svm, &permit).used);
    assert!(!exists(&pilot.svm, &token_receipt_address(&permit)));
    pilot.retire_tokens(&alice, &junk).unwrap();
    assert_eq!(pilot.balance(&alice.pubkey()), 10);
}

/// §7 item 4 for SPL tokens: balance, owner, mint and account substitutions, a frozen account,
/// and a used permit.
#[test]
fn spl_intake_rejects_short_balances_and_substituted_accounts() {
    let mut pilot = Pilot::activated(100);
    let (alice, bob) = (pilot.user(), pilot.user());
    let junk = pilot.permitted_tokens(&alice.pubkey(), 1_000, 1_000, 10);
    let other = pilot.permitted_tokens(&alice.pubkey(), 1_000, 1_000, 10);
    let bobs = pilot.permitted_tokens(&bob.pubkey(), 1_000, 1_000, 10);
    // Bob also holds some of alice's junk token.
    let admin = pilot.admin.insecure_clone();
    send(
        &mut pilot.svm,
        &[
            spl_associated_token_account::instruction::create_associated_token_account(&admin.pubkey(), &bob.pubkey(), &junk, &spl_token::ID),
            spl_token::instruction::mint_to(&spl_token::ID, &junk, &get_associated_token_address(&bob.pubkey(), &junk), &admin.pubkey(), &[], 2_000).unwrap(),
        ],
        &[&admin],
    )
    .unwrap();
    let short = pilot.permitted_tokens(&alice.pubkey(), 999, 1_000, 10);
    // Alice's reward account exists, so a reward-mint source fails on its permit, not on a missing account.
    pilot.ensure_token_account(&alice);
    let before = snapshot(&pilot);
    let base = || retire_tokens_accounts(&alice.pubkey(), &pilot.p, &junk, &pilot.mint);

    let cases: Vec<(&str, accounts::RetireTokensAndReward, &Keypair, &str)> = vec![
        ("less than the permit's amount", retire_tokens_accounts(&alice.pubkey(), &pilot.p, &short, &pilot.mint), &alice, "NotEnoughToRetire"),
        ("bob's account of the same mint", accounts::RetireTokensAndReward { source_token: get_associated_token_address(&bob.pubkey(), &junk), ..base() }, &alice, "WrongAssetOwner"),
        ("an account of another mint", accounts::RetireTokensAndReward { source_token: get_associated_token_address(&alice.pubkey(), &other), ..base() }, &alice, "ConstraintTokenMint"),
        ("another mint for this permit", accounts::RetireTokensAndReward { mint: other, ..base() }, &alice, "ConstraintSeeds"),
        ("another permit's receipt", accounts::RetireTokensAndReward { receipt: token_receipt_address(&pilot.p.token_permit(&other, &alice.pubkey())), ..base() }, &alice, "ConstraintSeeds"),
        ("bob signs alice's permit", accounts::RetireTokensAndReward { owner: bob.pubkey(), source_token: get_associated_token_address(&bob.pubkey(), &junk), owner_token: get_associated_token_address(&bob.pubkey(), &pilot.mint), ..base() }, &bob, "ConstraintSeeds"),
        ("bob's permit with alice signing", accounts::RetireTokensAndReward { permit: pilot.p.token_permit(&bobs, &bob.pubkey()), mint: bobs, ..base() }, &alice, "ConstraintSeeds"),
        ("the reward mint as junk", accounts::RetireTokensAndReward { mint: pilot.mint, source_token: get_associated_token_address(&alice.pubkey(), &pilot.mint), ..base() }, &alice, "ConstraintSeeds"),
    ];
    for (name, accounts, signer, code) in cases {
        expect_error(send(&mut pilot.svm, &[retire_tokens_ix_with(accounts)], &[signer]), code);
        assert_eq!(snapshot(&pilot), before, "{name} changed the state");
        assert_eq!(token_supply(&pilot.svm, &junk), 3_000, "{name} burned tokens");
    }
    // Bob holds this token too but has no permit for it.
    expect_error(pilot.retire_tokens(&bob, &junk), "AccountNotInitialized");

    // A frozen account: the burn fails inside the Token program and nothing changes.
    let frozen = create_junk_tokens(&mut pilot.svm, &admin, &alice.pubkey(), 0, 50, true);
    pilot.token_permit(&frozen, &alice.pubkey(), 50, 10).unwrap();
    let freeze = spl_token::instruction::freeze_account(&spl_token::ID, &get_associated_token_address(&alice.pubkey(), &frozen), &frozen, &admin.pubkey(), &[]).unwrap();
    send(&mut pilot.svm, &[freeze], &[&admin]).unwrap();
    let before = snapshot(&pilot);
    expect_error(pilot.retire_tokens(&alice, &frozen), "Account is frozen");
    assert_eq!(snapshot(&pilot), before);
    assert_eq!(token_supply(&pilot.svm, &frozen), 50);

    // A used permit cannot pay twice, even with a refilled account.
    pilot.retire_tokens(&alice, &junk).unwrap();
    let after = snapshot(&pilot);
    send(
        &mut pilot.svm,
        &[spl_associated_token_account::instruction::create_associated_token_account_idempotent(&admin.pubkey(), &alice.pubkey(), &junk, &spl_token::ID),
          spl_token::instruction::mint_to(&spl_token::ID, &junk, &get_associated_token_address(&alice.pubkey(), &junk), &admin.pubkey(), &[], 1_000).unwrap()],
        &[&admin],
    )
    .unwrap();
    expect_error(pilot.retire_tokens(&alice, &junk), "already in use");
    assert_eq!(snapshot(&pilot), after);
}

/// `create_token_permit` checks: admin only, live campaign, positive amount and reward, future
/// deadline, never the reward mint, legacy SPL mints only, one permit per owner and mint.
#[test]
fn token_permits_reject_the_reward_mint_token_2022_and_bad_input() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let junk = pilot.junk_tokens(&alice.pubkey(), 1_000);
    let admin = pilot.admin.insecure_clone();
    let (p, t0) = (Pdas { ..pilot.p }, pilot.t0);
    let permit = |admin: &Pubkey, mint: &Pubkey, amount: u64, reward: u64, deadline: i64| {
        create_token_permit_ix(admin, &p, mint, &alice.pubkey(), amount, reward, deadline)
    };

    expect_error(send(&mut pilot.svm, &[permit(&admin.pubkey(), &pilot.mint, 1, 1, t0 + HOUR)], &[&admin]), "RewardMintNotRetirable");
    expect_error(send(&mut pilot.svm, &[permit(&admin.pubkey(), &junk, 0, 1, t0 + HOUR)], &[&admin]), "ZeroAmount");
    expect_error(send(&mut pilot.svm, &[permit(&admin.pubkey(), &junk, 1, 0, t0 + HOUR)], &[&admin]), "ZeroReward");
    expect_error(send(&mut pilot.svm, &[permit(&admin.pubkey(), &junk, 1, 1, t0 - 1)], &[&admin]), "DeadlineInPast");
    expect_error(send(&mut pilot.svm, &[permit(&alice.pubkey(), &junk, 1, 1, t0 + HOUR)], &[&alice]), "NotAdmin");

    // A Token-2022 mint.
    let mint_2022 = Keypair::new();
    let create_2022 = [
        solana_system_interface::instruction::create_account(
            &admin.pubkey(),
            &mint_2022.pubkey(),
            pilot.svm.minimum_balance_for_rent_exemption(82),
            82,
            &spl_token_2022::ID,
        ),
        spl_token_2022::instruction::initialize_mint2(&spl_token_2022::ID, &mint_2022.pubkey(), &admin.pubkey(), None, 0).unwrap(),
    ];
    send(&mut pilot.svm, &create_2022, &[&admin, &mint_2022]).unwrap();
    expect_error(send(&mut pilot.svm, &[permit(&admin.pubkey(), &mint_2022.pubkey(), 1, 1, t0 + HOUR)], &[&admin]), "AccountOwnedByWrongProgram");

    pilot.set_pause(true).unwrap();
    expect_error(send(&mut pilot.svm, &[permit(&admin.pubkey(), &junk, 1, 1, t0 + HOUR)], &[&admin]), "IntakePaused");
    pilot.set_pause(false).unwrap();

    send(&mut pilot.svm, &[permit(&admin.pubkey(), &junk, 1_000, 5, t0 + HOUR)], &[&admin]).unwrap();
    let stored: TokenPermit = read(&pilot.svm, &pilot.p.token_permit(&junk, &alice.pubkey()));
    assert_eq!((stored.mint, stored.owner, stored.amount, stored.reward, stored.used), (junk, alice.pubkey(), 1_000, 5, false));
    pilot.warp(1);
    expect_error(send(&mut pilot.svm, &[permit(&admin.pubkey(), &junk, 1, 9, t0 + HOUR)], &[&admin]), "already in use");
}

/// §4.8: a Token Metadata NFT's mint is retired whole through §4.7, never as tokens. A plain SPL
/// burn would leave its metadata and edition, and its update authority could mint it again.
#[test]
fn an_nft_mint_cannot_be_retired_as_tokens() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let admin = pilot.admin.insecure_clone();

    // No token permit for an NFT, a pNFT or a print edition.
    let nft = pilot.tm(&alice.pubkey(), TmSpec::nft());
    let pnft = pilot.tm(&alice.pubkey(), TmSpec::pnft());
    let master = pilot.tm(&alice.pubkey(), TmSpec { print_supply: Some(PrintSupply::Limited(5)), ..TmSpec::nft() });
    let print = print_edition(&mut pilot.svm, &admin, &alice, &master);
    let before = snapshot(&pilot);
    for source in [&nft, &pnft, &print] {
        expect_error(pilot.token_permit(&source.mint, &alice.pubkey(), 1, 5), "NftNotRetirableAsTokens");
        assert!(nft_intact(&pilot.svm, source));
    }
    assert_eq!(snapshot(&pilot), before);

    // A mint its authority turns into an NFT after the token permit was issued is refused at
    // intake. Token Metadata moves the mint and freeze authority to the new master edition.
    let later = create_junk_tokens(&mut pilot.svm, &admin, &alice.pubkey(), 0, 1, true);
    pilot.token_permit(&later, &alice.pubkey(), 1, 5).unwrap();
    let edition = MasterEdition::find_pda(&later).0;
    let to_nft = TmCreateV1Builder::new()
        .metadata(Metadata::find_pda(&later).0)
        .master_edition(Some(edition))
        .mint(later, false)
        .authority(admin.pubkey())
        .payer(admin.pubkey())
        .update_authority(admin.pubkey(), true)
        .spl_token_program(Some(spl_token::ID))
        .name("later".to_string())
        .uri("https://example.invalid/later.json".to_string())
        .seller_fee_basis_points(0)
        .token_standard(TokenStandard::NonFungible)
        .print_supply(PrintSupply::Zero)
        .instruction();
    send(&mut pilot.svm, &[to_nft], &[&admin]).unwrap();
    let mint: Mint = read(&pilot.svm, &later);
    assert_eq!((Option::<Pubkey>::from(mint.mint_authority), Option::<Pubkey>::from(mint.freeze_authority)), (Some(edition), Some(edition)));
    let before = snapshot(&pilot);
    expect_error(pilot.retire_tokens(&alice, &later), "NftNotRetirableAsTokens");
    assert_eq!((token_supply(&pilot.svm, &later), token_balance(&pilot.svm, &alice.pubkey(), &later)), (1, Some(1)));
    assert_eq!(snapshot(&pilot), before);

    // Either authority alone is enough: here only the freeze authority is the edition address.
    let frozen_by_edition = create_junk_tokens(&mut pilot.svm, &admin, &alice.pubkey(), 0, 3, true);
    pilot.token_permit(&frozen_by_edition, &alice.pubkey(), 3, 5).unwrap();
    let hand_over = spl_token::instruction::set_authority(
        &spl_token::ID,
        &frozen_by_edition,
        Some(&MasterEdition::find_pda(&frozen_by_edition).0),
        spl_token::instruction::AuthorityType::FreezeAccount,
        &admin.pubkey(),
        &[],
    )
    .unwrap();
    send(&mut pilot.svm, &[hand_over], &[&admin]).unwrap();
    expect_error(pilot.retire_tokens(&alice, &frozen_by_edition), "NftNotRetirableAsTokens");

    // The same NFT is still retired normally as an NFT.
    pilot.permit(&nft.mint, &alice.pubkey(), 5).unwrap();
    pilot.retire_nft(&alice, &nft).unwrap();
    assert_eq!(token_supply(&pilot.svm, &nft.mint), 0);
}

// ---------------------------------------------------------------------------------------------
// Rules every intake method shares (§4.4 step 1)
// ---------------------------------------------------------------------------------------------

/// Budget, pause, deadline and closed-campaign rules stop Token Metadata and SPL intake the same
/// way they stop Core intake, without touching the source.
#[test]
fn budget_pause_deadline_and_close_apply_to_every_method() {
    let mut pilot = Pilot::activated(20);
    let alice = pilot.user();
    let big_nft = pilot.permitted_tm(&alice.pubkey(), TmSpec::nft(), 21);
    let big_tokens = pilot.permitted_tokens(&alice.pubkey(), 10, 10, 21);
    expect_error(pilot.retire_nft(&alice, &big_nft), "BudgetExhausted");
    expect_error(pilot.retire_tokens(&alice, &big_tokens), "BudgetExhausted");

    let nft = pilot.permitted_tm(&alice.pubkey(), TmSpec::pnft(), 5);
    let tokens = pilot.permitted_tokens(&alice.pubkey(), 10, 10, 5);
    pilot.set_pause(true).unwrap();
    expect_error(pilot.retire_nft(&alice, &nft), "IntakePaused");
    expect_error(pilot.retire_tokens(&alice, &tokens), "IntakePaused");
    pilot.set_pause(false).unwrap();

    pilot.warp(HOUR);
    expect_error(pilot.retire_nft(&alice, &nft), "PermitExpired");
    expect_error(pilot.retire_tokens(&alice, &tokens), "PermitExpired");
    pilot.warp(-HOUR);

    pilot.close_by_admin().unwrap();
    // Nothing was paid, so the close returned the Bin: intake stops at the Bin's status.
    assert_eq!(pilot.bin().status, BinStatus::Returned);
    expect_error(pilot.retire_nft(&alice, &nft), "BinNotActive");
    expect_error(pilot.retire_tokens(&alice, &tokens), "BinNotActive");
    assert!(nft_intact(&pilot.svm, &nft) && nft_intact(&pilot.svm, &big_nft));
    assert_eq!(token_supply(&pilot.svm, &tokens), 10);
}
