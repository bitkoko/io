//! Independent A3 checks: a holder account cannot impersonate the reserve, and a paused
//! campaign still permits permissionless recovery after the deadline.
mod common;
use common::*;

#[test]
fn holder_balance_cannot_impersonate_reserve_for_recovery() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let stranger = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 100);
    pilot.retire(&alice, &junk).unwrap();
    pilot.close_by_admin().unwrap();
    // Supply == Alice's balance. Substituting her account would make the zero-outstanding
    // calculation pass unless the stored reserve relationship is enforced first.
    let mut forged = return_unclaimed_ix(
        &stranger.pubkey(), &pilot.admin.pubkey(), &pilot.p, &pilot.bin_asset, &pilot.mint,
    );
    let reserve_meta = forged.accounts.iter_mut()
        .find(|meta| meta.pubkey == pilot.p.reserve(&pilot.mint)).unwrap();
    reserve_meta.pubkey = get_associated_token_address(&alice.pubkey(), &pilot.mint);
    expect_error(send(&mut pilot.svm, &[forged], &[&stranger]), "ReserveMismatch");
    assert_eq!(pilot.balance(&alice.pubkey()), 100);
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), pilot.p.bin);
    assert_eq!(pilot.bin().status, BinStatus::Active);
    pilot.redeem_at_most(&alice, &alice.pubkey(), 100).unwrap();
}

#[test]
fn pause_does_not_prevent_public_close_and_recovery_without_admin() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let stranger = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 40);
    pilot.retire(&alice, &junk).unwrap();
    pilot.set_pause(true).unwrap();
    let remaining = pilot.campaign().close_after - now(&pilot.svm);
    pilot.warp(remaining);
    pilot.close(&stranger).unwrap();
    pilot.send_to_reserve(&alice, 40);
    pilot.return_unclaimed(&stranger).unwrap();
    assert_eq!(pilot.bin().status, BinStatus::Returned);
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), pilot.admin.pubkey());
    expect_error(pilot.return_unclaimed(&stranger), "BinNotActive");
}
