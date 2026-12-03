//! Spec §4.3 and §4.8: an unused permit can be revoked, or replaced by its next revision with new
//! terms. An intake prepared against the old permit fails instead of taking the new terms. Used
//! permits and receipts never change.

mod common;
use common::*;

fn account_bytes(svm: &LiteSVM, address: &Pubkey) -> Vec<u8> {
    svm.get_account(address).expect("account exists").data
}

#[test]
fn a_revoked_permit_never_pays_and_stays_on_chain() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 10);
    let permit = pilot.p.permit(&junk);
    // Alice's client builds the intake while the permit is still good.
    let prepared = retire_ix(&alice.pubkey(), &pilot.p, &junk, &pilot.mint);

    let by_alice = revoke_permit_ix(&alice.pubkey(), &pilot.p, &permit);
    expect_error(send(&mut pilot.svm, &[by_alice], &[&alice]), "NotAdmin");
    let revoke = revoke_permit_ix(&pilot.admin.pubkey(), &pilot.p, &permit);
    send(&mut pilot.svm, std::slice::from_ref(&revoke), &[&pilot.admin]).unwrap();

    let before = snapshot(&pilot);
    expect_error(send(&mut pilot.svm, &[prepared], &[&alice]), "PermitRevoked");
    assert_eq!(snapshot(&pilot), before, "nothing was paid or recorded");
    assert!(!is_burned(&pilot.svm, &junk));
    assert_eq!(asset_owner(&pilot.svm, &junk), alice.pubkey());
    assert!(!exists(&pilot.svm, &receipt_address(&junk)));

    // Still on-chain with its terms, revoked and unused.
    let stored: Permit = read(&pilot.svm, &permit);
    assert!(stored.revoked && !stored.used);
    assert_eq!((stored.revision, stored.reward, stored.owner), (0, 10, alice.pubkey()));
    expect_error(send(&mut pilot.svm, &[revoke], &[&pilot.admin]), "PermitRevoked");
    // `create_permit` cannot issue the same source again: a correction is a new revision.
    expect_error(pilot.permit(&junk, &alice.pubkey(), 10), "already in use");

    // Revoking works while intake is paused and after the campaign closes.
    let paused = pilot.permitted_junk(&alice.pubkey(), 5);
    pilot.set_pause(true).unwrap();
    send(&mut pilot.svm, &[revoke_permit_ix(&pilot.admin.pubkey(), &pilot.p, &pilot.p.permit(&paused))], &[&pilot.admin]).unwrap();
    pilot.set_pause(false).unwrap();
    let late = pilot.permitted_junk(&alice.pubkey(), 5);
    let other = pilot.permitted_junk(&alice.pubkey(), 5);
    pilot.retire(&alice, &other).unwrap();
    pilot.close_by_admin().unwrap();
    send(&mut pilot.svm, &[revoke_permit_ix(&pilot.admin.pubkey(), &pilot.p, &pilot.p.permit(&late))], &[&pilot.admin]).unwrap();

    // A used permit cannot be revoked; it and its receipt are unchanged.
    let used = pilot.p.permit(&other);
    let (permit_bytes, receipt_bytes) = (account_bytes(&pilot.svm, &used), account_bytes(&pilot.svm, &receipt_address(&other)));
    let revoke_used = revoke_permit_ix(&pilot.admin.pubkey(), &pilot.p, &used);
    expect_error(send(&mut pilot.svm, &[revoke_used], &[&pilot.admin]), "PermitUsed");
    assert_eq!(account_bytes(&pilot.svm, &used), permit_bytes);
    assert_eq!(account_bytes(&pilot.svm, &receipt_address(&other)), receipt_bytes);
}

#[test]
fn a_replaced_permit_pays_only_its_new_terms() {
    let mut pilot = Pilot::activated(100);
    let (alice, bob) = (pilot.user(), pilot.user());
    let admin = pilot.admin.pubkey();
    let junk = pilot.permitted_junk(&alice.pubkey(), 10);
    let prepared = retire_ix(&alice.pubkey(), &pilot.p, &junk, &pilot.mint);

    // The admin lowers the reward to 4: revision 1.
    let replace = replace_permit_ix(&admin, &pilot.p, &junk, 0, &alice.pubkey(), 4, pilot.t0 + HOUR);
    send(&mut pilot.svm, std::slice::from_ref(&replace), &[&pilot.admin]).unwrap();
    let (old, new) = (pilot.p.permit(&junk), pilot.p.permit_at(&junk, 1));
    let old_permit: Permit = read(&pilot.svm, &old);
    assert!(old_permit.revoked && !old_permit.used);
    assert_eq!(old_permit.reward, 10, "the old terms are kept as they were");
    let new_permit: Permit = read(&pilot.svm, &new);
    assert_eq!((new_permit.revision, new_permit.reward, new_permit.owner), (1, 4, alice.pubkey()));
    assert_eq!(new_permit.terms_hash, [10; 32]);
    assert!(!new_permit.revoked && !new_permit.used);

    // The intake Alice prepared for 10 does not silently accept 4.
    let before = snapshot(&pilot);
    expect_error(send(&mut pilot.svm, &[prepared], &[&alice]), "PermitRevoked");
    assert_eq!(snapshot(&pilot), before);
    assert_eq!(asset_owner(&pilot.svm, &junk), alice.pubkey());

    // Against revision 1 it pays 4, and the receipt names revision 1.
    let current = retire_ix_with(accounts::RetireAndReward { permit: new, ..retire_accounts(&alice.pubkey(), &pilot.p, &junk, &pilot.mint) });
    send(&mut pilot.svm, &[current], &[&alice]).unwrap();
    assert!(is_burned(&pilot.svm, &junk));
    assert_eq!(pilot.balance(&alice.pubkey()), 4);
    let receipt: RetirementReceipt = read(&pilot.svm, &receipt_address(&junk));
    assert_eq!((receipt.permit, receipt.reward, receipt.terms_hash), (new, 4, [10; 32]));
    assert!(read::<Permit>(&pilot.svm, &new).used);

    // A used permit cannot be replaced or revoked, and an older revision cannot be replaced again.
    let (new_bytes, receipt_bytes) = (account_bytes(&pilot.svm, &new), account_bytes(&pilot.svm, &receipt_address(&junk)));
    let replace_used = replace_permit_ix(&admin, &pilot.p, &junk, 1, &alice.pubkey(), 9, pilot.t0 + HOUR);
    expect_error(send(&mut pilot.svm, &[replace_used], &[&pilot.admin]), "PermitUsed");
    expect_error(send(&mut pilot.svm, &[revoke_permit_ix(&admin, &pilot.p, &new)], &[&pilot.admin]), "PermitUsed");
    expect_error(send(&mut pilot.svm, &[replace], &[&pilot.admin]), "already in use");
    assert_eq!(account_bytes(&pilot.svm, &new), new_bytes);
    assert_eq!(account_bytes(&pilot.svm, &receipt_address(&junk)), receipt_bytes);

    // A permit issued to the wrong owner is corrected to the right one.
    let alices = pilot.junk(&alice.pubkey());
    pilot.permit(&alices, &bob.pubkey(), 5).unwrap();
    send(&mut pilot.svm, &[replace_permit_ix(&admin, &pilot.p, &alices, 0, &alice.pubkey(), 5, pilot.t0 + HOUR)], &[&pilot.admin]).unwrap();
    let alice_on_old = retire_ix(&alice.pubkey(), &pilot.p, &alices, &pilot.mint);
    expect_error(send(&mut pilot.svm, &[alice_on_old], &[&alice]), "WrongAssetOwner");
    let alice_on_new = retire_ix_with(accounts::RetireAndReward {
        permit: pilot.p.permit_at(&alices, 1),
        ..retire_accounts(&alice.pubkey(), &pilot.p, &alices, &pilot.mint)
    });
    send(&mut pilot.svm, &[alice_on_new], &[&alice]).unwrap();
    assert_eq!(pilot.balance(&alice.pubkey()), 9);

    // An expired permit gets a new deadline; a revoked one can be issued again.
    let expired = pilot.permitted_junk(&alice.pubkey(), 3);
    let revoked = pilot.permitted_junk(&alice.pubkey(), 3);
    send(&mut pilot.svm, &[revoke_permit_ix(&admin, &pilot.p, &pilot.p.permit(&revoked))], &[&pilot.admin]).unwrap();
    pilot.warp(2 * HOUR);
    expect_error(pilot.retire(&alice, &expired), "PermitExpired");
    let deadline = now(&pilot.svm) + HOUR;
    for source in [&expired, &revoked] {
        send(&mut pilot.svm, &[replace_permit_ix(&admin, &pilot.p, source, 0, &alice.pubkey(), 3, deadline)], &[&pilot.admin]).unwrap();
        let ix = retire_ix_with(accounts::RetireAndReward {
            permit: pilot.p.permit_at(source, 1),
            ..retire_accounts(&alice.pubkey(), &pilot.p, source, &pilot.mint)
        });
        send(&mut pilot.svm, &[ix], &[&alice]).unwrap();
    }
    assert_eq!(pilot.balance(&alice.pubkey()), 15);
    let campaign = pilot.campaign();
    assert_eq!((campaign.unallocated, campaign.paid), (85, 15));
}

#[test]
fn replace_permit_rejects_bad_input() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let admin = pilot.admin.pubkey();
    let junk = pilot.permitted_junk(&alice.pubkey(), 10);
    let other = pilot.permitted_junk(&alice.pubkey(), 10);
    let deadline = pilot.t0 + HOUR;

    let by_alice = replace_permit_ix(&alice.pubkey(), &pilot.p, &junk, 0, &alice.pubkey(), 10, deadline);
    expect_error(send(&mut pilot.svm, &[by_alice], &[&alice]), "NotAdmin");
    let zero = replace_permit_ix(&admin, &pilot.p, &junk, 0, &alice.pubkey(), 0, deadline);
    expect_error(send(&mut pilot.svm, &[zero], &[&pilot.admin]), "ZeroReward");
    let past = replace_permit_ix(&admin, &pilot.p, &junk, 0, &alice.pubkey(), 10, pilot.t0 - 1);
    expect_error(send(&mut pilot.svm, &[past], &[&pilot.admin]), "DeadlineInPast");
    // Another source's permit as the old one.
    let mut substituted = replace_permit_ix(&admin, &pilot.p, &junk, 0, &alice.pubkey(), 10, deadline);
    substituted.accounts[5].pubkey = pilot.p.permit(&other);
    expect_error(send(&mut pilot.svm, &[substituted], &[&pilot.admin]), "ConstraintSeeds");
    // A revision that does not exist yet.
    let ahead = replace_permit_ix(&admin, &pilot.p, &junk, 1, &alice.pubkey(), 10, deadline);
    expect_error(send(&mut pilot.svm, &[ahead], &[&pilot.admin]), "AccountNotInitialized");

    pilot.set_pause(true).unwrap();
    let paused = replace_permit_ix(&admin, &pilot.p, &junk, 0, &alice.pubkey(), 10, deadline);
    expect_error(send(&mut pilot.svm, &[paused], &[&pilot.admin]), "IntakePaused");
    pilot.set_pause(false).unwrap();
    pilot.retire(&alice, &other).unwrap();
    pilot.close_by_admin().unwrap();
    let closed = replace_permit_ix(&admin, &pilot.p, &junk, 0, &alice.pubkey(), 10, deadline);
    expect_error(send(&mut pilot.svm, &[closed], &[&pilot.admin]), "CampaignNotActive");

    let permit: Permit = read(&pilot.svm, &pilot.p.permit(&junk));
    assert!(!permit.revoked && !permit.used, "every refused replacement left it as it was");
    assert!(!exists(&pilot.svm, &pilot.p.permit_at(&junk, 1)));
}

#[test]
fn a_replaced_nft_permit_pays_only_its_new_terms() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let nft = pilot.permitted_tm(&alice.pubkey(), TmSpec::nft(), 10);
    let prepared = retire_nft_ix(&alice.pubkey(), &pilot.p, &nft, &pilot.mint);
    let replace = replace_permit_ix(&pilot.admin.pubkey(), &pilot.p, &nft.mint, 0, &alice.pubkey(), 4, pilot.t0 + HOUR);
    send(&mut pilot.svm, &[replace], &[&pilot.admin]).unwrap();

    let before = snapshot(&pilot);
    expect_error(send(&mut pilot.svm, &[prepared], &[&alice]), "PermitRevoked");
    assert_eq!(snapshot(&pilot), before);
    assert_eq!(token_supply(&pilot.svm, &nft.mint), 1);

    let current = retire_nft_ix_with(accounts::RetireMetadataNftAndReward {
        permit: pilot.p.permit_at(&nft.mint, 1),
        ..retire_nft_accounts(&alice.pubkey(), &pilot.p, &nft, &pilot.mint)
    });
    send(&mut pilot.svm, &[current], &[&alice]).unwrap();
    assert_eq!(token_supply(&pilot.svm, &nft.mint), 0);
    let receipt: RetirementReceipt = read(&pilot.svm, &receipt_address(&nft.mint));
    assert_eq!((receipt.method, receipt.reward, receipt.permit), (METHOD_TOKEN_METADATA_BURN, 4, pilot.p.permit_at(&nft.mint, 1)));
    assert_eq!(pilot.balance(&alice.pubkey()), 4);
}

#[test]
fn token_permits_are_revoked_and_replaced_the_same_way() {
    let mut pilot = Pilot::activated(100);
    let (alice, bob) = (pilot.user(), pilot.user());
    let admin = pilot.admin.pubkey();
    let junk = pilot.permitted_tokens(&alice.pubkey(), 100, 100, 10);
    let prepared = retire_tokens_ix(&alice.pubkey(), &pilot.p, &junk, &pilot.mint);

    // Corrected to 60 units for 4: revision 1, same mint and owner.
    let zero = replace_token_permit_ix(&admin, &pilot.p, &junk, &alice.pubkey(), 0, 0, 4, pilot.t0 + HOUR);
    expect_error(send(&mut pilot.svm, &[zero], &[&pilot.admin]), "ZeroAmount");
    let by_alice = replace_token_permit_ix(&alice.pubkey(), &pilot.p, &junk, &alice.pubkey(), 0, 60, 4, pilot.t0 + HOUR);
    expect_error(send(&mut pilot.svm, &[by_alice], &[&alice]), "NotAdmin");
    let replace = replace_token_permit_ix(&admin, &pilot.p, &junk, &alice.pubkey(), 0, 60, 4, pilot.t0 + HOUR);
    send(&mut pilot.svm, &[replace], &[&pilot.admin]).unwrap();
    let (old, new) = (pilot.p.token_permit(&junk, &alice.pubkey()), pilot.p.token_permit_at(&junk, &alice.pubkey(), 1));
    let old_permit: TokenPermit = read(&pilot.svm, &old);
    assert!(old_permit.revoked && !old_permit.used);
    assert_eq!((old_permit.amount, old_permit.reward), (100, 10));
    let new_permit: TokenPermit = read(&pilot.svm, &new);
    assert_eq!((new_permit.revision, new_permit.amount, new_permit.reward, new_permit.owner, new_permit.mint), (1, 60, 4, alice.pubkey(), junk));

    // The intake prepared for 100 units and 10 fails; nothing is burned.
    let before = snapshot(&pilot);
    expect_error(send(&mut pilot.svm, &[prepared], &[&alice]), "PermitRevoked");
    assert_eq!(snapshot(&pilot), before);
    assert_eq!(token_supply(&pilot.svm, &junk), 100);

    let current = retire_tokens_ix_with(retire_tokens_accounts_at(&alice.pubkey(), &pilot.p, &junk, &pilot.mint, 1));
    send(&mut pilot.svm, &[current], &[&alice]).unwrap();
    assert_eq!(token_supply(&pilot.svm, &junk), 40);
    assert_eq!(balance(&pilot.svm, &alice.pubkey(), &junk), 40);
    assert_eq!(pilot.balance(&alice.pubkey()), 4);
    let receipt: RetirementReceipt = read(&pilot.svm, &token_receipt_address(&new));
    assert_eq!((receipt.amount, receipt.reward, receipt.permit, receipt.method), (60, 4, new, METHOD_SPL_BURN));
    assert!(!exists(&pilot.svm, &token_receipt_address(&old)));

    // Used: neither revoked nor replaced, and unchanged.
    let bytes = account_bytes(&pilot.svm, &new);
    expect_error(send(&mut pilot.svm, &[revoke_token_permit_ix(&admin, &pilot.p, &new)], &[&pilot.admin]), "PermitUsed");
    let again = replace_token_permit_ix(&admin, &pilot.p, &junk, &alice.pubkey(), 1, 40, 4, pilot.t0 + HOUR);
    expect_error(send(&mut pilot.svm, &[again], &[&pilot.admin]), "PermitUsed");
    assert_eq!(account_bytes(&pilot.svm, &new), bytes);

    // Revoked: Bob's intake fails and his tokens stay; then he gets a new revision.
    let bobs = pilot.permitted_tokens(&bob.pubkey(), 50, 50, 5);
    let bobs_permit = pilot.p.token_permit(&bobs, &bob.pubkey());
    expect_error(send(&mut pilot.svm, &[revoke_token_permit_ix(&bob.pubkey(), &pilot.p, &bobs_permit)], &[&bob]), "NotAdmin");
    send(&mut pilot.svm, &[revoke_token_permit_ix(&admin, &pilot.p, &bobs_permit)], &[&pilot.admin]).unwrap();
    expect_error(pilot.retire_tokens(&bob, &bobs), "PermitRevoked");
    assert_eq!(token_supply(&pilot.svm, &bobs), 50);
    expect_error(send(&mut pilot.svm, &[revoke_token_permit_ix(&admin, &pilot.p, &bobs_permit)], &[&pilot.admin]), "PermitRevoked");
    expect_error(pilot.token_permit(&bobs, &bob.pubkey(), 50, 5), "already in use");
    let reissue = replace_token_permit_ix(&admin, &pilot.p, &bobs, &bob.pubkey(), 0, 50, 5, pilot.t0 + HOUR);
    send(&mut pilot.svm, &[reissue], &[&pilot.admin]).unwrap();
    let bob_now = retire_tokens_ix_with(retire_tokens_accounts_at(&bob.pubkey(), &pilot.p, &bobs, &pilot.mint, 1));
    send(&mut pilot.svm, &[bob_now], &[&bob]).unwrap();
    assert_eq!(token_supply(&pilot.svm, &bobs), 0);
    assert_eq!(pilot.balance(&bob.pubkey()), 5);
    let campaign = pilot.campaign();
    assert_eq!((campaign.unallocated, campaign.paid), (91, 9));
}
