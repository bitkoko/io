//! Happy paths for the v0 pilot: spec §7 items 1 and 10, and the plain close of item 8.

mod common;
use common::*;

/// §7 item 1: activate, permit, intake twice, close, redeem, checking every balance and counter.
/// §7 item 10: compute units and transaction sizes of the intake and the redemption.
#[test]
fn full_loop_retire_close_redeem() {
    let mut pilot = Pilot::activated(100);
    let (alice, bob, carol) = (pilot.user(), pilot.user(), pilot.user());
    let dave = Pubkey::new_unique();

    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), pilot.p.bin, "the Bin PDA holds the Bin");
    let config: Config = read(&pilot.svm, &pilot.p.config);
    assert_eq!(config.bin, pilot.p.bin);
    let campaign = pilot.campaign();
    assert_eq!((campaign.budget, campaign.unallocated, campaign.paid), (100, 100, 0));
    assert_eq!(campaign.status, CampaignStatus::Active);

    // §4.3 and §4.4: two retirements at their permit's fixed reward.
    let junk_a = pilot.permitted_junk(&alice.pubkey(), 30);
    let junk_b = pilot.permitted_junk(&bob.pubkey(), 20);
    let retire_a = retire_ix(&alice.pubkey(), &pilot.p, &junk_a, &pilot.mint);
    let retire_size = tx_size(&pilot.svm, &[retire_a.clone()], &[&alice]);
    let cu_retire = send(&mut pilot.svm, &[retire_a], &[&alice]).unwrap();
    pilot.retire(&bob, &junk_b).unwrap();

    for source in [&junk_a, &junk_b] {
        assert!(is_burned(&pilot.svm, source), "source asset is burned");
        let permit: Permit = read(&pilot.svm, &pilot.p.permit(source));
        assert!(permit.used);
    }
    assert_eq!(pilot.balance(&alice.pubkey()), 30);
    assert_eq!(pilot.balance(&bob.pubkey()), 20);
    assert_eq!(pilot.reserve_balance(), 50);
    let campaign = pilot.campaign();
    assert_eq!((campaign.budget, campaign.unallocated, campaign.paid), (100, 50, 50));
    assert_eq!(campaign.budget, campaign.unallocated + campaign.paid, "§5: B = U + P");

    // §6: the stored head equals the chain recomputed from the receipts.
    let receipts = [receipt_address(&junk_a), receipt_address(&junk_b)];
    for (sequence, address) in (1u64..).zip(&receipts) {
        assert_eq!(read::<RetirementReceipt>(&pilot.svm, address).sequence, sequence);
    }
    let bin = pilot.bin();
    assert_eq!(bin.receipt_count, 2);
    assert_eq!(bin.history_head, recompute_head(&pilot.svm, &receipts));

    // §4.5 (D1): close burns the unpaid 50 and fixes the cost at the 50 left.
    pilot.close_by_admin().unwrap();
    let campaign = pilot.campaign();
    assert_eq!(campaign.status, CampaignStatus::Closed);
    assert_eq!((campaign.unallocated, campaign.burned_at_close), (0, 50));
    assert_eq!(pilot.bin().cost, 50);
    assert_eq!(pilot.supply(), 50);
    assert_eq!(pilot.reserve_balance(), 0);

    // §4.6: carol assembles all 50 units, redeems, and the Bin goes to dave.
    pilot.give(&alice, &carol.pubkey(), 30);
    pilot.give(&bob, &carol.pubkey(), 20);
    let redeem = redeem_ix(&carol.pubkey(), &dave, &pilot.p, &pilot.bin_asset, &pilot.mint);
    let redeem_size = tx_size(&pilot.svm, &[redeem.clone()], &[&carol]);
    let cu_redeem = send(&mut pilot.svm, &[redeem], &[&carol]).unwrap();

    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), dave, "the Bin is delivered");
    assert_eq!(pilot.supply(), 0, "all supply consumed");
    assert_eq!(pilot.balance(&carol.pubkey()), 0);
    assert_eq!(pilot.bin().status, BinStatus::Redeemed);
    let redemption: RedemptionReceipt = read(&pilot.svm, &pilot.p.redemption());
    assert_eq!((redemption.redeemer, redemption.recipient, redemption.amount), (carol.pubkey(), dave, 50));

    assert!(retire_size <= PACKET_DATA_SIZE && redeem_size <= PACKET_DATA_SIZE);
    println!("retire_and_reward: {cu_retire} compute units, {retire_size} of {PACKET_DATA_SIZE} bytes");
    println!("redeem_bin: {cu_redeem} compute units, {redeem_size} of {PACKET_DATA_SIZE} bytes");
}

/// §4.5: closing with no tokens outside the reserve burns everything and returns the Bin.
#[test]
fn close_with_nothing_paid_returns_bin_to_admin() {
    let mut pilot = Pilot::activated(100);
    pilot.close_by_admin().unwrap();

    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), pilot.admin.pubkey());
    assert_eq!(pilot.bin().status, BinStatus::Returned);
    assert_eq!(pilot.supply(), 0);
    let campaign = pilot.campaign();
    assert_eq!((campaign.status, campaign.burned_at_close), (CampaignStatus::Closed, 100));
}
