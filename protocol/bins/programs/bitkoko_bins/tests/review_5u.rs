//! Regression tests for the step 5u review findings (`docs/BINS-REVIEW-5U.md`), fixed in step 5v.
//! At `5475f83` these tests pinned down the unfixed behaviour; each now asserts the fix. The
//! finding's ID is in the test's name. F3 and F4 are client findings: F3's program side is here,
//! the rest is checked on a local validator by `client/scripts/review-5u-probe.ts`.

mod common;
use common::*;
use mpl_core::accounts::AssetSigner;

/// Alice 30 and Bob 20, closed: cost 50.
fn closed_at_50() -> (Pilot, Keypair, Keypair) {
    let mut pilot = Pilot::activated(100);
    let (alice, bob) = (pilot.user(), pilot.user());
    let a = pilot.permitted_junk(&alice.pubkey(), 30);
    let b = pilot.permitted_junk(&bob.pubkey(), 20);
    pilot.retire(&alice, &a).unwrap();
    pilot.retire(&bob, &b).unwrap();
    pilot.close_by_admin().unwrap();
    (pilot, alice, bob)
}

/// F1, fixed: after the close, once every token is burned or back in the reserve, anyone can send
/// the Bin to the recovery recipient fixed at activation, and only there.
#[test]
fn f1_with_nothing_outstanding_after_the_close_anyone_returns_the_bin_to_its_recovery_recipient() {
    let (mut pilot, alice, bob) = closed_at_50();
    let stranger = pilot.user();
    pilot.holder_burn(&alice, 30);
    pilot.send_to_reserve(&bob, 19);
    expect_error(pilot.return_unclaimed(&stranger), "TokensOutstanding");
    pilot.send_to_reserve(&bob, 1);
    assert_eq!(pilot.outstanding(), 0);
    expect_error(pilot.redeem(&bob, &bob.pubkey()), "NothingOutstanding");

    // Nobody chooses the destination at call time.
    let to_stranger = return_unclaimed_ix(&stranger.pubkey(), &stranger.pubkey(), &pilot.p, &pilot.bin_asset, &pilot.mint);
    expect_error(send(&mut pilot.svm, &[to_stranger], &[&stranger]), "RecipientNotAllowed");
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), pilot.p.bin);

    pilot.return_unclaimed(&stranger).unwrap();
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), pilot.admin.pubkey(), "the Pilot's recovery recipient");
    assert_eq!(pilot.bin().status, BinStatus::Returned);
    expect_error(pilot.return_unclaimed(&stranger), "BinNotActive");
    expect_error(pilot.redeem(&bob, &bob.pubkey()), "BinNotActive");
    assert!(!exists(&pilot.svm, &pilot.p.redemption()));
}

/// F1: before the close, `close_campaign` already handles a zero supply, so the new instruction
/// refuses; after a redemption it has nothing to return.
#[test]
fn f1_return_needs_a_closed_campaign_and_a_vaulted_bin() {
    let mut pilot = Pilot::activated(30);
    let alice = pilot.user();
    let a = pilot.permitted_junk(&alice.pubkey(), 30);
    pilot.retire(&alice, &a).unwrap();
    pilot.send_to_reserve(&alice, 30);
    expect_error(pilot.return_unclaimed(&alice), "CampaignNotActive");
    pilot.close_by_admin().unwrap();
    assert_eq!(pilot.bin().status, BinStatus::Returned);
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), pilot.admin.pubkey());
    expect_error(pilot.return_unclaimed(&alice), "BinNotActive");

    let (mut redeemed, alice, bob) = closed_at_50();
    redeemed.give(&bob, &alice.pubkey(), 20);
    redeemed.redeem(&alice, &alice.pubkey()).unwrap();
    expect_error(redeemed.return_unclaimed(&bob), "BinNotActive");
    assert_eq!(asset_owner(&redeemed.svm, &redeemed.bin_asset), alice.pubkey());
}

/// F1: the recovery recipient is whatever activation named, not the admin, both for a return at
/// the close and afterwards; it can never be an address of the deployment.
#[test]
fn f1_the_recovery_recipient_is_fixed_at_activation() {
    let mut svm = setup();
    let admin = funded(&mut svm);
    let artist = funded(&mut svm);
    let bin_asset = create_core_asset(&mut svm, &admin, &admin.pubkey(), "bin");
    let p = Pdas::for_asset(&bin_asset);
    let mint = create_reward_mint(&mut svm, &admin, &p.campaign, MintSpec::good(10));
    init_config(&mut svm, &admin, &mint, &p);
    let close_after = now(&svm) + DAY;

    let deployment_addresses = [
        p.bin,
        p.campaign,
        p.config,
        p.redemption(),
        p.reserve(&mint),
        bin_asset,
        AssetSigner::find_pda(&bin_asset).0,
        bitkoko_bins::ID,
        mpl_core::ID,
        spl_token::ID,
        Pubkey::default(),
    ];
    for recovery in deployment_addresses {
        let ix = activate_ix_with_recovery(&admin.pubkey(), &bin_asset, &mint, &p, 10, close_after, &recovery);
        expect_error(send(&mut svm, &[ix], &[&admin]), "RecipientNotAllowed");
    }

    let ix = activate_ix_with_recovery(&admin.pubkey(), &bin_asset, &mint, &p, 10, close_after, &artist.pubkey());
    send(&mut svm, &[ix], &[&admin]).unwrap();
    assert_eq!(read::<Bin>(&svm, &p.bin).recovery, artist.pubkey());
    // Nothing paid: the close burns all 10 and finds no token outstanding. The admin's key in the
    // recovery account is refused; the Bin goes to the artist.
    let to_admin = close_ix(&admin.pubkey(), &admin.pubkey(), &p, &bin_asset, &mint);
    expect_error(send(&mut svm, &[to_admin], &[&admin]), "RecipientNotAllowed");
    send(&mut svm, &[close_ix(&admin.pubkey(), &artist.pubkey(), &p, &bin_asset, &mint)], &[&admin]).unwrap();
    assert_eq!(asset_owner(&svm, &bin_asset), artist.pubkey());
    assert_eq!(read::<Bin>(&svm, &p.bin).status, BinStatus::Returned);
}

/// F2, fixed: a redemption never burns more than its signer allowed. Before redemption opens,
/// intakes raise what it will burn; a bound set from an earlier quote then refuses.
#[test]
fn f2_redemption_burns_at_most_what_the_redeemer_allowed() {
    let mut pilot = Pilot::activated(100);
    let (alice, bob) = (pilot.user(), pilot.user());
    let a = pilot.permitted_junk(&alice.pubkey(), 30);
    let b = pilot.permitted_junk(&bob.pubkey(), 70);
    pilot.retire(&alice, &a).unwrap();
    let early_quote = pilot.outstanding();
    assert_eq!(early_quote, 30, "read while the campaign still pays out: not actionable");
    expect_error(pilot.redeem_at_most(&alice, &alice.pubkey(), early_quote), "RedemptionNotOpen");

    pilot.retire(&bob, &b).unwrap(); // U reaches 0: redemption opens without a close
    pilot.give(&bob, &alice.pubkey(), 70);
    expect_error(pilot.redeem_at_most(&alice, &alice.pubkey(), early_quote), "BurnAboveMaximum");
    expect_error(pilot.redeem_at_most(&alice, &alice.pubkey(), 99), "BurnAboveMaximum");
    assert_eq!((pilot.balance(&alice.pubkey()), pilot.bin().status), (100, BinStatus::Active));

    // Once open, the amount only falls: a bound from an open quote stays good.
    let open_quote = pilot.outstanding();
    pilot.send_to_reserve(&alice, 4);
    pilot.redeem_at_most(&alice, &alice.pubkey(), open_quote).unwrap();
    let burned = read::<RedemptionReceipt>(&pilot.svm, &pilot.p.redemption()).amount;
    assert_eq!((open_quote, burned), (100, 96));
}

/// F3 (no defect in the program): lamports sent ahead to an address the program will create
/// do not block it. Anchor's `init` takes over a pre-funded system account. The client's
/// revision lookup was the defect (fixed in `client/src/bins.ts`).
#[test]
fn f3_prefunded_addresses_do_not_block_the_program() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let source = pilot.permitted_junk(&alice.pubkey(), 40);
    for address in [pilot.p.permit_at(&source, 1), receipt_address(&source), pilot.p.redemption()] {
        pilot.svm.airdrop(&address, 1_000_000).unwrap();
    }

    let replace = replace_permit_ix(&pilot.admin.pubkey(), &pilot.p, &source, 0, &alice.pubkey(), 50, pilot.t0 + HOUR);
    send(&mut pilot.svm, &[replace], &[&pilot.admin]).unwrap();
    let mut accounts = retire_accounts(&alice.pubkey(), &pilot.p, &source, &pilot.mint);
    accounts.permit = pilot.p.permit_at(&source, 1);
    send(&mut pilot.svm, &[retire_ix_with(accounts)], &[&alice]).unwrap();
    assert_eq!(read::<RetirementReceipt>(&pilot.svm, &receipt_address(&source)).reward, 50);

    pilot.close_by_admin().unwrap();
    pilot.redeem(&alice, &alice.pubkey()).unwrap();
    assert_eq!(read::<RedemptionReceipt>(&pilot.svm, &pilot.p.redemption()).amount, 50);
}

/// F5, fixed: the upgrade authority cannot name itself as the admin (D8 keeps them apart).
#[test]
fn f5_init_config_refuses_the_upgrade_authority_as_admin() {
    let mut svm = setup();
    let upgrader = funded(&mut svm);
    let admin = funded(&mut svm);
    set_upgrade_authority(&mut svm, Some(&upgrader.pubkey()));
    let bin_asset = create_core_asset(&mut svm, &upgrader, &upgrader.pubkey(), "bin");
    let p = Pdas::for_asset(&bin_asset);
    let mint = create_reward_mint(&mut svm, &upgrader, &p.campaign, MintSpec::good(100));
    let itself = init_config_ix(&upgrader.pubkey(), &upgrader.pubkey(), &mint, &p);
    expect_error(send(&mut svm, &[itself], &[&upgrader]), "AdminIsUpgradeAuthority");
    assert!(!exists(&svm, &p.config));
    send(&mut svm, &[init_config_ix(&upgrader.pubkey(), &admin.pubkey(), &mint, &p)], &[&upgrader]).unwrap();
    assert_eq!(read::<Config>(&svm, &p.config).admin, admin.pubkey());
}

/// F6, fixed: `init_config` checks what it can already know about the reward mint (0 decimals,
/// no freeze authority). Its supply and mint authority are checked at activation, after the
/// supply is minted.
#[test]
fn f6_init_config_refuses_a_reward_mint_activation_would_refuse() {
    let mut svm = setup();
    let upgrader = funded(&mut svm);
    let admin = funded(&mut svm);
    set_upgrade_authority(&mut svm, Some(&upgrader.pubkey()));
    let bin_asset = create_core_asset(&mut svm, &admin, &admin.pubkey(), "bin");
    let p = Pdas::for_asset(&bin_asset);
    let six_decimals = create_reward_mint(&mut svm, &admin, &p.campaign, MintSpec { decimals: 6, ..MintSpec::good(100) });
    let freezable = create_reward_mint(&mut svm, &admin, &p.campaign, MintSpec { freeze_authority: true, ..MintSpec::good(100) });
    for mint in [six_decimals, freezable] {
        let init = init_config_ix(&upgrader.pubkey(), &admin.pubkey(), &mint, &p);
        expect_error(send(&mut svm, &[init], &[&upgrader]), "BadRewardMint");
    }
    assert!(!exists(&svm, &p.config));

    // A mint whose authority is still live passes: the supply is minted before activation.
    let unminted = create_reward_mint(&mut svm, &admin, &p.campaign, MintSpec { revoke_mint_authority: false, ..MintSpec::good(100) });
    send(&mut svm, &[init_config_ix(&upgrader.pubkey(), &admin.pubkey(), &unminted, &p)], &[&upgrader]).unwrap();
    assert_eq!(read::<Config>(&svm, &p.config).reward_mint, unminted);
}
