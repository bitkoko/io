//! Regression tests for the fresh-eyes review of 2026-11-09 (handoff step 5k): the Bin's update
//! authority (D7), the redemption recipient, and the `close_after` range. Real Metaplex Core.

mod common;
use common::*;
use mpl_core::accounts::{AssetSigner, BaseAssetV1};
use mpl_core::instructions::{AddPluginV1Builder, CreateV1Builder, UpdateV1Builder};
use mpl_core::types::{Attributes, Plugin, UpdateAuthority};

fn update_authority(svm: &LiteSVM, asset: &Pubkey) -> UpdateAuthority {
    BaseAssetV1::from_bytes(&svm.get_account(asset).unwrap().data).unwrap().update_authority
}

/// A fresh deployment whose Bin asset has `authority` as update authority (the admin's own if
/// None), activated with `close_after` = now + `close_in`. Returns the svm, admin, asset and result.
fn activation(close_in: i64, authority: Option<Pubkey>, set_none_first: bool) -> (LiteSVM, Keypair, Pubkey, Result<u64, String>) {
    let mut svm = setup();
    let admin = funded(&mut svm);
    let asset = Keypair::new();
    let mut create = CreateV1Builder::new();
    create
        .asset(asset.pubkey())
        .payer(admin.pubkey())
        .owner(Some(admin.pubkey()))
        .name("bin".to_string())
        .uri("https://example.invalid/bin.json".to_string());
    if let Some(authority) = authority {
        create.update_authority(Some(authority));
    }
    send(&mut svm, &[create.instruction()], &[&admin, &asset]).unwrap();
    if set_none_first {
        let none = UpdateV1Builder::new()
            .asset(asset.pubkey())
            .payer(admin.pubkey())
            .authority(Some(admin.pubkey()))
            .new_update_authority(UpdateAuthority::None)
            .instruction();
        send(&mut svm, &[none], &[&admin]).unwrap();
    }
    let p = Pdas::for_asset(&asset.pubkey());
    let mint = create_reward_mint(&mut svm, &admin, &p.campaign, MintSpec::good(100));
    init_config(&mut svm, &admin, &mint, &p);
    let close_after = now(&svm) + close_in;
    let result = send(&mut svm, &[activate_ix(&admin.pubkey(), &asset.pubkey(), &mint, &p, 100, close_after)], &[&admin]);
    (svm, admin, asset.pubkey(), result)
}

/// Finding 1: activation removes the admin's update authority, so nobody can rewrite the vaulted
/// artwork or add a plugin that makes it unredeemable; redemption still works.
#[test]
fn the_vaulted_bin_has_no_update_authority() {
    let mut pilot = Pilot::activated(10);
    let admin = pilot.admin.insecure_clone();
    let alice = pilot.user();
    assert_eq!(update_authority(&pilot.svm, &pilot.bin_asset), UpdateAuthority::None);
    let before = pilot.svm.get_account(&pilot.bin_asset).unwrap();

    let rename = UpdateV1Builder::new()
        .asset(pilot.bin_asset)
        .payer(admin.pubkey())
        .authority(Some(admin.pubkey()))
        .new_name("another artwork".to_string())
        .instruction();
    assert!(send(&mut pilot.svm, &[rename], &[&admin]).is_err(), "the admin can no longer rename it");
    let plugin = AddPluginV1Builder::new()
        .asset(pilot.bin_asset)
        .payer(admin.pubkey())
        .authority(Some(admin.pubkey()))
        .plugin(Plugin::Attributes(Attributes { attribute_list: vec![] }))
        .instruction();
    assert!(send(&mut pilot.svm, &[plugin], &[&admin]).is_err(), "nor add a plugin");
    assert_eq!(pilot.svm.get_account(&pilot.bin_asset).unwrap().data, before.data);

    let junk = pilot.permitted_junk(&alice.pubkey(), 10);
    pilot.retire(&alice, &junk).unwrap();
    pilot.redeem(&alice, &alice.pubkey()).unwrap();
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), alice.pubkey());
    assert_eq!(update_authority(&pilot.svm, &pilot.bin_asset), UpdateAuthority::None);
}

/// Finding 1: a Bin whose update authority someone else holds is refused (the admin could not
/// remove it); one that already has none is accepted as it is.
#[test]
fn activation_accepts_only_an_update_authority_the_admin_holds_or_none() {
    let stranger = Pubkey::new_unique();
    let (svm, admin, asset, result) = activation(DAY, Some(stranger), false);
    expect_error(result, "BinUpdateAuthority");
    assert_eq!(asset_owner(&svm, &asset), admin.pubkey(), "nothing moved");
    assert_eq!(update_authority(&svm, &asset), UpdateAuthority::Address(stranger));

    let (svm, _, asset, result) = activation(DAY, None, true);
    result.unwrap();
    assert_eq!(update_authority(&svm, &asset), UpdateAuthority::None);
    assert_eq!(asset_owner(&svm, &asset), Pdas::for_asset(&asset).bin);
}

/// Finding 3: redemption refuses the deployment's own addresses and the programs it calls; nothing
/// is burned. Redemption to a user still works afterwards.
#[test]
fn redemption_refuses_the_deployments_own_addresses() {
    let mut pilot = Pilot::activated(10);
    let alice = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 10);
    pilot.retire(&alice, &junk).unwrap();
    let not_allowed = [
        pilot.p.bin,
        pilot.p.campaign,
        pilot.p.config,
        pilot.p.redemption(),
        pilot.p.reserve(&pilot.mint),
        pilot.bin_asset,
        AssetSigner::find_pda(&pilot.bin_asset).0,
        bitkoko_bins::ID,
        mpl_core::ID,
        spl_token::ID,
        Pubkey::default(), // the System program
    ];
    for recipient in not_allowed {
        expect_error(pilot.redeem(&alice, &recipient), "RecipientNotAllowed");
        assert_eq!((pilot.balance(&alice.pubkey()), pilot.supply()), (10, 10), "nothing burned");
        assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), pilot.p.bin);
    }
    let bob = pilot.user();
    pilot.redeem(&alice, &bob.pubkey()).unwrap();
    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), bob.pubkey());
}

/// Finding 4: `close_after` must lie ahead and at most a year away, which also refuses a
/// millisecond timestamp passed as seconds.
#[test]
fn close_after_must_lie_ahead_and_within_a_year() {
    let year = bitkoko_bins::MAX_CLOSE_AFTER;
    // The last: a 2023 timestamp in milliseconds, read as seconds, about 54,000 years ahead.
    for close_in in [-DAY, -1, 0, year + 1, 1_700_000_000_000] {
        let (svm, admin, asset, result) = activation(close_in, None, false);
        expect_error(result, "CloseAfterOutOfRange");
        assert_eq!(asset_owner(&svm, &asset), admin.pubkey());
    }
    for close_in in [1, year] {
        let (_, _, _, result) = activation(close_in, None, false);
        result.unwrap();
    }
}
