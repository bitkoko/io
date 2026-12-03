//! Spec §4.6 (D2 Part 1): redemption burns every token outstanding, the reward supply less the
//! reserve's balance, instead of the cost fixed at the close. Tokens holders burned or sent to the
//! reserve no longer block it. With nothing outstanding, nobody can redeem.

mod common;
use common::*;

/// Alice 30 and Bob 20, closed: cost 50.
fn closed_at_50() -> (Pilot, Keypair, Keypair) {
    let mut pilot = Pilot::activated(100);
    let (alice, bob) = (pilot.user(), pilot.user());
    let a = pilot.permitted_junk(&alice.pubkey(), 30);
    let b = pilot.permitted_junk(&bob.pubkey(), 20);
    pilot.retire(&alice, &a).unwrap();
    pilot.retire(&bob, &b).unwrap();
    pilot.close_by_admin().unwrap();
    assert_eq!(pilot.bin().cost, 50);
    (pilot, alice, bob)
}

#[test]
fn tokens_burned_after_the_close_no_longer_block_redemption() {
    let (mut pilot, alice, bob) = closed_at_50();
    pilot.holder_burn(&bob, 5);
    assert_eq!(pilot.supply(), 45, "fewer tokens than the cost: unredeemable before D2 Part 1");

    pilot.give(&bob, &alice.pubkey(), 14);
    expect_error(pilot.redeem(&alice, &alice.pubkey()), "InsufficientTokens");
    pilot.give(&bob, &alice.pubkey(), 1);
    pilot.redeem(&alice, &alice.pubkey()).unwrap();

    let redemption: RedemptionReceipt = read(&pilot.svm, &pilot.p.redemption());
    assert_eq!(redemption.amount, 45, "it burned what was outstanding");
    assert_eq!(pilot.supply(), 0);
    assert_eq!(pilot.bin().cost, 50, "the cost fixed at the close is never changed");
    assert_eq!(pilot.bin().status, BinStatus::Redeemed);
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), alice.pubkey());
}

#[test]
fn tokens_sent_to_the_reserve_are_not_outstanding() {
    let (mut pilot, alice, bob) = closed_at_50();
    pilot.send_to_reserve(&bob, 4);
    pilot.give(&bob, &alice.pubkey(), 16);
    assert_eq!((pilot.balance(&alice.pubkey()), pilot.reserve_balance()), (46, 4));

    pilot.redeem(&alice, &alice.pubkey()).unwrap();
    let redemption: RedemptionReceipt = read(&pilot.svm, &pilot.p.redemption());
    assert_eq!(redemption.amount, 46);
    // The reserve is not touched: its 4 stay there, and nobody can move them.
    assert_eq!((pilot.supply(), pilot.reserve_balance()), (4, 4));
}

#[test]
fn a_fully_paid_campaign_redeems_what_is_outstanding() {
    // U = 0 without a close: the reserve can hold only what was sent to it directly.
    let mut pilot = Pilot::activated(30);
    let (alice, bob) = (pilot.user(), pilot.user());
    let a = pilot.permitted_junk(&alice.pubkey(), 25);
    let b = pilot.permitted_junk(&bob.pubkey(), 5);
    pilot.retire(&alice, &a).unwrap();
    pilot.retire(&bob, &b).unwrap();
    pilot.send_to_reserve(&bob, 2);
    pilot.holder_burn(&bob, 1);
    pilot.give(&bob, &alice.pubkey(), 2);

    pilot.redeem(&alice, &alice.pubkey()).unwrap();
    let redemption: RedemptionReceipt = read(&pilot.svm, &pilot.p.redemption());
    assert_eq!(redemption.amount, 27, "30 - 2 in the reserve - 1 burned");
    let campaign = pilot.campaign();
    assert_eq!((campaign.status, campaign.burned_at_close), (CampaignStatus::Closed, 0));
    assert_eq!(pilot.bin().cost, 30);
    assert_eq!((pilot.supply(), pilot.reserve_balance()), (2, 2));
}

#[test]
fn with_nothing_outstanding_nobody_redeems() {
    let (mut pilot, alice, bob) = closed_at_50();
    pilot.holder_burn(&alice, 30);
    pilot.send_to_reserve(&bob, 20);
    assert_eq!(pilot.supply(), pilot.reserve_balance(), "every token left is in the reserve");

    // Someone with an empty reward account cannot burn zero and take the Bin.
    let mallory = pilot.user();
    pilot.ensure_token_account(&mallory);
    for redeemer in [&mallory, &alice, &bob] {
        expect_error(pilot.redeem(redeemer, &redeemer.pubkey()), "NothingOutstanding");
    }
    assert_eq!(pilot.bin().status, BinStatus::Active);
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), pilot.p.bin, "the Bin stays in the vault");
    assert!(!exists(&pilot.svm, &pilot.p.redemption()));
}

#[test]
fn a_substituted_reserve_is_rejected() {
    let (mut pilot, alice, bob) = closed_at_50();
    pilot.holder_burn(&bob, 20);
    // Bob's empty reward account in place of the reserve would make all 30 of Alice's tokens
    // look like 30, and a fuller account would make fewer look outstanding.
    let mut ix = redeem_ix(&alice.pubkey(), &alice.pubkey(), &pilot.p, &pilot.bin_asset, &pilot.mint);
    let reserve = pilot.p.reserve(&pilot.mint);
    let position = ix.accounts.iter().position(|a| a.pubkey == reserve).unwrap();
    ix.accounts[position].pubkey = get_associated_token_address(&alice.pubkey(), &pilot.mint);
    expect_error(send(&mut pilot.svm, &[ix], &[&alice]), "ReserveMismatch");
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), pilot.p.bin);
    pilot.redeem(&alice, &alice.pubkey()).unwrap();
    assert_eq!(read::<RedemptionReceipt>(&pilot.svm, &pilot.p.redemption()).amount, 30);
}
