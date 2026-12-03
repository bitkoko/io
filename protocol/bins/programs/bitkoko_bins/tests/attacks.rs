//! Failure and attack tests: spec §7 items 2, 3, 4, 5, 7, 8 and 9.
//! Every rejected transaction must leave the protocol's state exactly as it was.

mod common;
use common::*;
use mpl_core::instructions::TransferV1Builder;

const CORE_SUCCESS: &str = "Program CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d success";
const TOKEN_SUCCESS: &str = "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success";

// ---------------------------------------------------------------------------------------------
// §7 items 2 and 3: atomicity
// ---------------------------------------------------------------------------------------------

#[test]
fn a_failure_after_the_core_burn_rolls_back_the_whole_intake() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 10);
    let before = snapshot(&pilot);

    let ix = retire_ix(&alice.pubkey(), &pilot.p, &junk, &pilot.mint);
    let units = fail_after(&mut pilot.svm, &ix, &alice, CORE_SUCCESS);
    println!("intake ran out of compute at {units} units, after Core reported the burn");

    assert_eq!(snapshot(&pilot), before);
    assert!(!is_burned(&pilot.svm, &junk), "the burn was rolled back");
    assert_eq!(asset_owner(&pilot.svm, &junk), alice.pubkey());
    assert_eq!(pilot.balance(&alice.pubkey()), 0);
    assert!(!exists(&pilot.svm, &receipt_address(&junk)));
    assert!(!read::<Permit>(&pilot.svm, &pilot.p.permit(&junk)).used);

    pilot.retire(&alice, &junk).unwrap();
    assert_eq!(pilot.balance(&alice.pubkey()), 10, "the same intake succeeds with enough compute");
}

#[test]
fn a_failure_after_the_token_burn_rolls_back_the_redemption() {
    let mut pilot = Pilot::activated(30);
    let alice = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 30);
    pilot.retire(&alice, &junk).unwrap();

    let ix = redeem_ix(&alice.pubkey(), &alice.pubkey(), &pilot.p, &pilot.bin_asset, &pilot.mint);
    let units = fail_after(&mut pilot.svm, &ix, &alice, TOKEN_SUCCESS);
    println!("redemption ran out of compute at {units} units, after the token burn");

    assert_eq!(pilot.balance(&alice.pubkey()), 30, "the token burn was rolled back");
    assert_eq!(pilot.supply(), 30);
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), pilot.p.bin);
    assert_eq!(pilot.bin().status, BinStatus::Active);
    assert!(!exists(&pilot.svm, &pilot.p.redemption()));

    pilot.redeem(&alice, &alice.pubkey()).unwrap();
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), alice.pubkey());
}

// ---------------------------------------------------------------------------------------------
// §7 item 4: rejected intakes
// ---------------------------------------------------------------------------------------------

#[test]
fn the_same_asset_cannot_be_retired_or_permitted_twice() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 10);
    pilot.retire(&alice, &junk).unwrap();
    let before = snapshot(&pilot);

    assert!(pilot.retire(&alice, &junk).is_err());
    assert!(pilot.permit(&junk, &alice.pubkey(), 10).is_err());
    assert_eq!(snapshot(&pilot), before);
    assert_eq!(pilot.balance(&alice.pubkey()), 10);
}

#[test]
fn an_expired_permit_is_rejected() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 10);
    pilot.warp(HOUR); // exactly the deadline; intake requires `now < deadline`
    let before = snapshot(&pilot);

    expect_error(pilot.retire(&alice, &junk), "PermitExpired");
    assert_eq!(snapshot(&pilot), before);
    assert_eq!(asset_owner(&pilot.svm, &junk), alice.pubkey());
}

#[test]
fn only_the_permit_owner_who_still_owns_the_asset_can_retire_it() {
    let mut pilot = Pilot::activated(100);
    let (alice, bob) = (pilot.user(), pilot.user());
    let junk = pilot.permitted_junk(&alice.pubkey(), 10);
    let before = snapshot(&pilot);

    expect_error(pilot.retire(&bob, &junk), "WrongAssetOwner");

    // Alice gives the asset away: her permit no longer matches its owner, and Bob has no permit.
    let give = TransferV1Builder::new()
        .asset(junk)
        .payer(alice.pubkey())
        .authority(Some(alice.pubkey()))
        .new_owner(bob.pubkey())
        .instruction();
    send(&mut pilot.svm, &[give], &[&alice]).unwrap();
    expect_error(pilot.retire(&alice, &junk), "WrongAssetOwner");
    expect_error(pilot.retire(&bob, &junk), "WrongAssetOwner");

    assert_eq!(snapshot(&pilot), before);
    assert_eq!(asset_owner(&pilot.svm, &junk), bob.pubkey());
}

#[test]
fn substituted_accounts_are_rejected() {
    let mut pilot = Pilot::activated(100);
    let (alice, carol) = (pilot.user(), pilot.user());
    let junk = pilot.permitted_junk(&alice.pubkey(), 10);
    let other_junk = pilot.permitted_junk(&carol.pubkey(), 10);
    pilot.ensure_token_account(&carol);
    // A second mint, with 5 tokens in an account of Alice's.
    let other_mint = create_reward_mint(&mut pilot.svm, &pilot.admin, &alice.pubkey(), MintSpec::good(5));
    let before = snapshot(&pilot);

    let base = || retire_accounts(&alice.pubkey(), &pilot.p, &junk, &pilot.mint);
    let variants: Vec<(&str, accounts::RetireAndReward)> = vec![
        ("another reward mint", accounts::RetireAndReward { reward_mint: other_mint, ..base() }),
        (
            "a reserve of another mint",
            accounts::RetireAndReward { reserve: get_associated_token_address(&alice.pubkey(), &other_mint), ..base() },
        ),
        (
            "someone else's account as the reserve",
            accounts::RetireAndReward { reserve: get_associated_token_address(&carol.pubkey(), &pilot.mint), ..base() },
        ),
        (
            "someone else's account for the reward",
            accounts::RetireAndReward { owner_token: get_associated_token_address(&carol.pubkey(), &pilot.mint), ..base() },
        ),
        ("a fake Core program", accounts::RetireAndReward { mpl_core_program: spl_token::ID, ..base() }),
        ("a fake token program", accounts::RetireAndReward { token_program: mpl_core::ID, ..base() }),
        ("the campaign as the Bin", accounts::RetireAndReward { bin: pilot.p.campaign, ..base() }),
        ("the Bin as the campaign", accounts::RetireAndReward { campaign: pilot.p.bin, ..base() }),
        ("another asset's permit", accounts::RetireAndReward { permit: pilot.p.permit(&other_junk), ..base() }),
        ("another asset's receipt", accounts::RetireAndReward { receipt: receipt_address(&other_junk), ..base() }),
        ("an unknown config", accounts::RetireAndReward { config: Pubkey::new_unique(), ..base() }),
    ];
    for (name, accounts) in variants {
        let result = send(&mut pilot.svm, &[retire_ix_with(accounts)], &[&alice]);
        assert!(result.is_err(), "intake with {name} succeeded");
        assert_eq!(snapshot(&pilot), before, "intake with {name} changed state");
    }
    assert_eq!(asset_owner(&pilot.svm, &junk), alice.pubkey());
    assert_eq!(pilot.balance(&carol.pubkey()), 0);

    pilot.retire(&alice, &junk).unwrap();
    assert_eq!(pilot.balance(&alice.pubkey()), 10, "the correct accounts still work");
}

#[test]
fn assets_with_plugins_a_collection_or_no_core_owner_are_rejected() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let with_plugin = create_core_asset_with_plugin(&mut pilot.svm, &pilot.admin, &alice.pubkey());
    let in_collection = create_core_asset_in_collection(&mut pilot.svm, &pilot.admin, &alice.pubkey());

    for source in [with_plugin, in_collection] {
        pilot.permit(&source, &alice.pubkey(), 10).unwrap();
        let before = snapshot(&pilot);
        expect_error(pilot.retire(&alice, &source), "UnsupportedAssetProfile");
        assert_eq!(snapshot(&pilot), before);
        assert_eq!(asset_owner(&pilot.svm, &source), alice.pubkey());
    }

    // A token account is not a Core asset.
    pilot.ensure_token_account(&alice);
    let not_core = get_associated_token_address(&alice.pubkey(), &pilot.mint);
    pilot.permit(&not_core, &alice.pubkey(), 10).unwrap();
    expect_error(pilot.retire(&alice, &not_core), "NotCoreAsset");
}

#[test]
fn create_permit_rejects_bad_input() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let junk = pilot.junk(&alice.pubkey());
    let bin_asset = pilot.bin_asset;

    expect_error(pilot.permit(&junk, &alice.pubkey(), 0), "ZeroReward");
    let deadline_now = create_permit_ix(&pilot.admin.pubkey(), &pilot.p, &junk, &alice.pubkey(), 5, pilot.t0);
    expect_error(send(&mut pilot.svm, &[deadline_now], &[&pilot.admin]), "DeadlineInPast");
    expect_error(pilot.permit(&bin_asset, &alice.pubkey(), 5), "CannotRetireBin");
    let by_alice = create_permit_ix(&alice.pubkey(), &pilot.p, &junk, &alice.pubkey(), 5, pilot.t0 + HOUR);
    expect_error(send(&mut pilot.svm, &[by_alice], &[&alice]), "NotAdmin");
    assert!(!exists(&pilot.svm, &pilot.p.permit(&junk)));
}

/// One `init_config` and activation attempt on a fresh deployment, with the given reward mint and
/// cost. Since step 5v `init_config` refuses what it can already know is wrong with the mint (F6).
fn activation_attempt(spec: MintSpec, cost: u64) -> Result<u64, String> {
    let mut svm = setup();
    let admin = funded(&mut svm);
    let upgrader = funded(&mut svm);
    let asset = create_core_asset(&mut svm, &admin, &admin.pubkey(), "bin");
    let p = Pdas::for_asset(&asset);
    let mint = create_reward_mint(&mut svm, &admin, &p.campaign, spec);
    set_upgrade_authority(&mut svm, Some(&upgrader.pubkey()));
    send(&mut svm, &[init_config_ix(&upgrader.pubkey(), &admin.pubkey(), &mint, &p)], &[&upgrader])?;
    let close_after = now(&svm) + DAY;
    send(&mut svm, &[activate_ix(&admin.pubkey(), &asset, &mint, &p, cost, close_after)], &[&admin])
}

#[test]
fn activation_rejects_a_bad_reward_mint_or_reserve() {
    let good = MintSpec::good(100);
    expect_error(activation_attempt(MintSpec { revoke_mint_authority: false, ..good }, 100), "BadRewardMint");
    expect_error(activation_attempt(MintSpec { freeze_authority: true, ..good }, 100), "BadRewardMint");
    expect_error(activation_attempt(MintSpec { decimals: 2, ..good }, 100), "BadRewardMint");
    expect_error(activation_attempt(good, 99), "BadRewardMint");
    expect_error(
        activation_attempt(MintSpec { reserve_amount: 90, elsewhere_amount: 10, ..good }, 100),
        "ReserveMismatch",
    );
    expect_error(activation_attempt(MintSpec::good(0), 0), "ZeroCost");
    assert!(activation_attempt(good, 100).is_ok(), "the valid setup activates");
}

/// Activation on a fresh deployment where `make_bin` creates the Bin asset (given admin and Alice).
fn activation_with_bin(make_bin: fn(&mut LiteSVM, &Keypair, &Keypair) -> Pubkey) -> Result<u64, String> {
    let mut svm = setup();
    let admin = funded(&mut svm);
    let alice = funded(&mut svm);
    let asset = make_bin(&mut svm, &admin, &alice);
    let p = Pdas::for_asset(&asset);
    let mint = create_reward_mint(&mut svm, &admin, &p.campaign, MintSpec::good(100));
    init_config(&mut svm, &admin, &mint, &p);
    let close_after = now(&svm) + DAY;
    send(&mut svm, &[activate_ix(&admin.pubkey(), &asset, &mint, &p, 100, close_after)], &[&admin])
}

#[test]
fn activation_rejects_an_unsupported_or_foreign_bin() {
    expect_error(
        activation_with_bin(|svm, admin, _| create_core_asset_with_plugin(svm, admin, &admin.pubkey())),
        "UnsupportedAssetProfile",
    );
    // A collection member without its collection account; with it, an unsealed collection is
    // refused too (sealed_collection.rs).
    expect_error(
        activation_with_bin(|svm, admin, _| create_core_asset_in_collection(svm, admin, &admin.pubkey())),
        "CollectionAccountMismatch",
    );
    expect_error(
        activation_with_bin(|svm, admin, alice| create_core_asset(svm, admin, &alice.pubkey(), "alices")),
        "WrongAssetOwner",
    );
}

#[test]
fn a_deployment_gets_one_config_and_one_bin() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();

    // Not even the upgrade authority can initialize twice (the test admin is both).
    let again = init_config_ix(&pilot.admin.pubkey(), &alice.pubkey(), &pilot.mint, &pilot.p);
    expect_error(send(&mut pilot.svm, &[again], &[&pilot.admin]), "already in use");
    assert_eq!(read::<Config>(&pilot.svm, &pilot.p.config).admin, pilot.admin.pubkey());

    // A second Bin, with an (empty) reserve so that the account checks pass and the rule is reached.
    let second = create_core_asset(&mut pilot.svm, &pilot.admin, &pilot.admin.pubkey(), "second");
    let p2 = Pdas::for_asset(&second);
    let reserve = spl_associated_token_account::instruction::create_associated_token_account(
        &pilot.admin.pubkey(),
        &p2.campaign,
        &pilot.mint,
        &spl_token::ID,
    );
    send(&mut pilot.svm, &[reserve], &[&pilot.admin]).unwrap();
    let activate = activate_ix(&pilot.admin.pubkey(), &second, &pilot.mint, &p2, 100, pilot.t0 + DAY);
    expect_error(send(&mut pilot.svm, &[activate], &[&pilot.admin]), "BinAlreadyActivated");
    assert_eq!(asset_owner(&pilot.svm, &second), pilot.admin.pubkey());

    // Someone other than the admin cannot activate either (on a fresh deployment).
    let mut svm = setup();
    let admin = funded(&mut svm);
    let mallory = funded(&mut svm);
    let asset = create_core_asset(&mut svm, &admin, &mallory.pubkey(), "bin");
    let p = Pdas::for_asset(&asset);
    let mint = create_reward_mint(&mut svm, &admin, &p.campaign, MintSpec::good(100));
    init_config(&mut svm, &admin, &mint, &p);
    let by_mallory = activate_ix(&mallory.pubkey(), &asset, &mint, &p, 100, now(&svm) + DAY);
    expect_error(send(&mut svm, &[by_mallory], &[&mallory]), "NotAdmin");
}

// ---------------------------------------------------------------------------------------------
// §7 item 5: no overspending, one redemption
// ---------------------------------------------------------------------------------------------

#[test]
fn intakes_cannot_overspend_the_budget() {
    let mut pilot = Pilot::activated(50);
    let (alice, bob) = (pilot.user(), pilot.user());
    let a = pilot.permitted_junk(&alice.pubkey(), 30);
    let b = pilot.permitted_junk(&bob.pubkey(), 30);
    let c = pilot.permitted_junk(&bob.pubkey(), 20);

    pilot.retire(&alice, &a).unwrap();
    let before = snapshot(&pilot);
    expect_error(pilot.retire(&bob, &b), "BudgetExhausted");
    assert_eq!(snapshot(&pilot), before);
    assert_eq!(asset_owner(&pilot.svm, &b), bob.pubkey(), "nothing was burned");

    pilot.retire(&bob, &c).unwrap();
    let campaign = pilot.campaign();
    assert_eq!((campaign.unallocated, campaign.paid), (0, 50), "a reward that fits exactly is paid");
}

#[test]
fn a_bin_is_redeemed_once_and_only_when_redemption_is_open() {
    let mut pilot = Pilot::activated(100);
    let (alice, bob) = (pilot.user(), pilot.user());
    let junk = pilot.permitted_junk(&alice.pubkey(), 40);
    pilot.retire(&alice, &junk).unwrap();

    expect_error(pilot.redeem(&alice, &alice.pubkey()), "RedemptionNotOpen");
    pilot.close_by_admin().unwrap();
    assert_eq!(pilot.bin().cost, 40);

    pilot.give(&alice, &bob.pubkey(), 1);
    expect_error(pilot.redeem(&alice, &alice.pubkey()), "InsufficientTokens");
    pilot.give(&bob, &alice.pubkey(), 1);

    pilot.redeem(&alice, &alice.pubkey()).unwrap();
    assert!(pilot.redeem(&alice, &alice.pubkey()).is_err(), "second redemption");
    assert!(pilot.redeem(&bob, &bob.pubkey()).is_err(), "redemption by someone else");
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), alice.pubkey());
    assert_eq!(pilot.supply(), 0);
}

#[test]
fn a_fully_paid_campaign_is_redeemable_without_a_close() {
    let mut pilot = Pilot::activated(30);
    let alice = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 30);
    pilot.retire(&alice, &junk).unwrap();

    pilot.redeem(&alice, &alice.pubkey()).unwrap();
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), alice.pubkey());
    assert_eq!(pilot.campaign().status, CampaignStatus::Closed, "redemption closes the campaign");
}

// ---------------------------------------------------------------------------------------------
// §7 item 7: what the admin cannot do
// ---------------------------------------------------------------------------------------------

#[test]
fn the_admin_cannot_take_the_bin_or_the_reserve_mint_or_rewrite_a_permit() {
    let mut pilot = Pilot::activated(100);
    let admin = pilot.admin.pubkey();
    let alice = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 10);
    let admin_keypair = pilot.admin.insecure_clone();
    pilot.ensure_token_account(&admin_keypair);
    let admin_token = get_associated_token_address(&admin, &pilot.mint);
    let reserve = pilot.p.reserve(&pilot.mint);

    let attempts: Vec<(&str, Instruction)> = vec![
        (
            "move the vaulted Bin",
            TransferV1Builder::new()
                .asset(pilot.bin_asset)
                .payer(admin)
                .authority(Some(admin))
                .new_owner(admin)
                .instruction(),
        ),
        (
            "transfer from the reserve",
            spl_token::instruction::transfer(&spl_token::ID, &reserve, &admin_token, &admin, &[], 10).unwrap(),
        ),
        (
            "burn from the reserve",
            spl_token::instruction::burn(&spl_token::ID, &reserve, &pilot.mint, &admin, &[], 10).unwrap(),
        ),
        (
            "mint more",
            spl_token::instruction::mint_to(&spl_token::ID, &pilot.mint, &admin_token, &admin, &[], 10).unwrap(),
        ),
        (
            "rewrite a permit's reward",
            create_permit_ix(&admin, &pilot.p, &junk, &alice.pubkey(), 90, pilot.t0 + HOUR),
        ),
    ];
    for (name, ix) in attempts {
        assert!(send(&mut pilot.svm, &[ix], &[&pilot.admin]).is_err(), "the admin could {name}");
    }

    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), pilot.p.bin);
    assert_eq!((pilot.reserve_balance(), pilot.supply()), (100, 100));
    assert_eq!(read::<Permit>(&pilot.svm, &pilot.p.permit(&junk)).reward, 10);
    assert_eq!(pilot.bin().cost, 100);
}

#[test]
fn pause_stops_intake_and_permits_but_never_redemption() {
    let mut pilot = Pilot::activated(30);
    let alice = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 30);
    let later = pilot.junk(&alice.pubkey());

    pilot.set_pause(true).unwrap();
    expect_error(pilot.retire(&alice, &junk), "IntakePaused");
    expect_error(pilot.permit(&later, &alice.pubkey(), 1), "IntakePaused");

    pilot.set_pause(false).unwrap();
    pilot.retire(&alice, &junk).unwrap();
    pilot.set_pause(true).unwrap();
    pilot.redeem(&alice, &alice.pubkey()).unwrap();
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), alice.pubkey());
}

#[test]
fn only_the_admin_can_pause() {
    let mut pilot = Pilot::activated(30);
    let mallory = pilot.user();
    let ix = set_pause_ix(&mallory.pubkey(), &pilot.p, true);
    expect_error(send(&mut pilot.svm, &[ix], &[&mallory]), "NotAdmin");
    assert!(!read::<Config>(&pilot.svm, &pilot.p.config).intake_paused);
}

// ---------------------------------------------------------------------------------------------
// §7 item 8: closing
// ---------------------------------------------------------------------------------------------

#[test]
fn non_admins_can_close_only_after_close_after_and_only_once() {
    let mut pilot = Pilot::activated(100);
    let (alice, bob) = (pilot.user(), pilot.user());
    let junk = pilot.permitted_junk(&alice.pubkey(), 10);
    pilot.retire(&alice, &junk).unwrap();

    expect_error(pilot.close(&bob), "CloseNotYetAllowed");
    pilot.warp(DAY);
    pilot.close(&bob).unwrap();
    assert_eq!((pilot.campaign().status, pilot.bin().cost), (CampaignStatus::Closed, 10));
    expect_error(pilot.close_by_admin(), "CampaignNotActive");
}

#[test]
fn close_prices_the_bin_at_the_supply_left() {
    let mut pilot = Pilot::activated(100);
    let (alice, bob, carol) = (pilot.user(), pilot.user(), pilot.user());
    let a = pilot.permitted_junk(&alice.pubkey(), 30);
    let b = pilot.permitted_junk(&bob.pubkey(), 20);
    pilot.retire(&alice, &a).unwrap();
    pilot.retire(&bob, &b).unwrap();

    pilot.holder_burn(&bob, 5); // E = 5
    pilot.send_to_reserve(&alice, 3); // sent straight to the reserve
    assert_eq!(pilot.reserve_balance(), 53);

    pilot.close_by_admin().unwrap();
    let campaign = pilot.campaign();
    assert_eq!((campaign.unallocated, campaign.burned_at_close), (0, 53));
    assert_eq!(pilot.supply(), 42, "100 - 53 burned at close - 5 burned by Bob");
    assert_eq!(pilot.bin().cost, 42, "the cost is the supply left, so the Bin stays redeemable");

    pilot.give(&alice, &carol.pubkey(), 27);
    pilot.give(&bob, &carol.pubkey(), 15);
    pilot.redeem(&carol, &carol.pubkey()).unwrap();
    assert_eq!((pilot.supply(), asset_owner(&pilot.svm, &pilot.bin_asset)), (0, carol.pubkey()));
}

#[test]
fn close_after_every_paid_token_was_burned_returns_the_bin() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 30);
    pilot.retire(&alice, &junk).unwrap();
    pilot.holder_burn(&alice, 30);

    pilot.close_by_admin().unwrap();
    assert_eq!(pilot.bin().status, BinStatus::Returned);
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), pilot.admin.pubkey());
    assert_eq!(pilot.supply(), 0);
}

// ---------------------------------------------------------------------------------------------
// §7 item 9: the history chain
// ---------------------------------------------------------------------------------------------

#[test]
fn a_changed_reordered_or_missing_receipt_breaks_the_history_chain() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let mut receipts = vec![];
    for reward in [5, 6, 7] {
        let junk = pilot.permitted_junk(&alice.pubkey(), reward);
        pilot.retire(&alice, &junk).unwrap();
        receipts.push(receipt_address(&junk));
    }
    let head = pilot.bin().history_head;
    assert_eq!(recompute_head(&pilot.svm, &receipts), head);

    // One changed byte in the middle receipt's data.
    let mut prior = [0u8; 32];
    for (i, address) in receipts.iter().enumerate() {
        let mut data = pilot.svm.get_account(address).unwrap().data[8..].to_vec();
        if i == 1 {
            data[192] ^= 1; // first byte of `reward`, after six 32-byte keys
        }
        prior = chain_step(&prior, address, &data);
    }
    assert_ne!(prior, head, "a changed receipt");
    assert_ne!(recompute_head(&pilot.svm, &[receipts[1], receipts[0], receipts[2]]), head, "reordered");
    assert_ne!(recompute_head(&pilot.svm, &[receipts[0], receipts[2]]), head, "one missing");
}
