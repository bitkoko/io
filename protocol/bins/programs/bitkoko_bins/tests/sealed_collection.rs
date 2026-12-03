//! The migrated-artwork profile (docs/BINS-MIGRATED-ARTWORK-PROFILE.md §3, option A), against the
//! real Metaplex Core program: a Bin may also be a member of a sealed collection, held by nobody,
//! whose asset and collection carry only plugins nobody can use to stop, move, freeze or change the
//! artwork. Its name and link must be locked. The Bin keeps its collection through activation,
//! redemption and return, and the check runs again each time it moves.
mod common;

use bitkoko_bins::core_asset::SEALED_AUTHORITY;
use common::*;
use mpl_core::instructions::{AddPluginV1Builder, CreateCollectionV2Builder, CreateV2Builder, UpdateCollectionV1Builder};
use mpl_core::types::{
    AppDataInitInfo, Attribute, Attributes, Creator, ExternalPluginAdapterInitInfo, ExternalPluginAdapterSchema, FreezeDelegate,
    ImmutableMetadata, PermanentFreezeDelegate, Plugin, PluginAuthority, PluginAuthorityPair, Royalties, RuleSet, UpdateAuthority,
    UpdateDelegate,
};

const NONE: Option<PluginAuthority> = Some(PluginAuthority::None);

fn pair(plugin: Plugin, authority: Option<PluginAuthority>) -> PluginAuthorityPair {
    PluginAuthorityPair { plugin, authority }
}

/// The shape the Mint page and the Gateway write: locked traits and a locked name and link on the
/// piece, royalties with no rule set on the collection.
fn locked_piece() -> Vec<PluginAuthorityPair> {
    vec![
        pair(Plugin::Attributes(Attributes { attribute_list: vec![Attribute { key: "Medium".into(), value: "Test".into() }] }), NONE),
        pair(Plugin::ImmutableMetadata(ImmutableMetadata {}), NONE),
    ]
}
fn royalties(creator: &Pubkey, rule_set: RuleSet) -> PluginAuthorityPair {
    pair(Plugin::Royalties(Royalties { basis_points: 500, creators: vec![Creator { address: *creator, percentage: 100 }], rule_set }), NONE)
}

struct Art {
    asset: Pubkey,
    collection: Pubkey,
}

struct Shape {
    piece: Vec<PluginAuthorityPair>,
    piece_external: Vec<ExternalPluginAdapterInitInfo>,
    collection: Vec<PluginAuthorityPair>,
    collection_external: Vec<ExternalPluginAdapterInitInfo>,
    seal: bool,
}

impl Shape {
    fn good(creator: &Pubkey) -> Self {
        Shape { piece: locked_piece(), piece_external: vec![], collection: vec![royalties(creator, RuleSet::None)], collection_external: vec![], seal: true }
    }
}

/// A collection by `creator` with one piece owned by `owner`, sealed if the shape says so.
fn make_art(svm: &mut LiteSVM, creator: &Keypair, owner: &Pubkey, shape: Shape) -> Art {
    let collection = Keypair::new();
    let mut create_collection = CreateCollectionV2Builder::new();
    create_collection
        .collection(collection.pubkey())
        .payer(creator.pubkey())
        .name("Sealed".to_string())
        .uri("https://arweave.net/collection".to_string())
        .plugins(shape.collection);
    if !shape.collection_external.is_empty() {
        create_collection.external_plugin_adapters(shape.collection_external);
    }
    send(svm, &[create_collection.instruction()], &[creator, &collection]).unwrap();

    let asset = Keypair::new();
    let mut create = CreateV2Builder::new();
    create
        .asset(asset.pubkey())
        .collection(Some(collection.pubkey()))
        .authority(Some(creator.pubkey()))
        .payer(creator.pubkey())
        .owner(Some(*owner))
        .name("Piece".to_string())
        .uri("https://arweave.net/piece".to_string())
        .plugins(shape.piece);
    if !shape.piece_external.is_empty() {
        create.external_plugin_adapters(shape.piece_external);
    }
    send(svm, &[create.instruction()], &[creator, &asset]).unwrap();

    if shape.seal {
        let seal = UpdateCollectionV1Builder::new()
            .collection(collection.pubkey())
            .payer(creator.pubkey())
            .authority(Some(creator.pubkey()))
            .new_update_authority(Some(SEALED_AUTHORITY))
            .instruction();
        send(svm, &[seal], &[creator]).unwrap();
    }
    Art { asset: asset.pubkey(), collection: collection.pubkey() }
}

/// A fresh deployment whose admin holds `art` (made by `shape_of`), and its activation.
fn activation(shape_of: impl FnOnce(&Pubkey) -> Shape, collection: Option<fn(&Art) -> Pubkey>) -> (Pilot, Art, Result<u64, String>) {
    let mut svm = setup();
    let admin = funded(&mut svm);
    let art = make_art(&mut svm, &admin, &admin.pubkey(), shape_of(&admin.pubkey()));
    let p = Pdas::for_asset(&art.asset);
    let cost = 100;
    let mint = create_reward_mint(&mut svm, &admin, &p.campaign, MintSpec::good(cost));
    let t0 = now(&svm);
    init_config(&mut svm, &admin, &mint, &p);
    let mut activate = activate_ix(&admin.pubkey(), &art.asset, &mint, &p, cost, t0 + DAY);
    if let Some(account) = collection {
        activate = with_collection(activate, &account(&art));
    }
    let result = send(&mut svm, &[activate], &[&admin]);
    (Pilot { svm, admin, bin_asset: art.asset, mint, p, t0, cost }, art, result)
}

fn its_collection(art: &Art) -> Pubkey {
    art.collection
}

fn update_authority(svm: &LiteSVM, asset: &Pubkey) -> UpdateAuthority {
    let data = svm.get_account(asset).unwrap().data;
    mpl_core::accounts::BaseAssetV1::from_bytes(&data).unwrap().update_authority
}

#[test]
fn a_piece_of_a_sealed_collection_is_vaulted_and_redeemed_with_its_collection() {
    let (mut pilot, art, activated) = activation(Shape::good, Some(its_collection));
    let units = activated.unwrap();
    // §5 of the profile: the cost of reading both plugin registries at activation.
    let bare_units = {
        let mut svm = setup();
        let admin = funded(&mut svm);
        let asset = create_core_asset(&mut svm, &admin, &admin.pubkey(), "bare");
        let p = Pdas::for_asset(&asset);
        let mint = create_reward_mint(&mut svm, &admin, &p.campaign, MintSpec::good(100));
        init_config(&mut svm, &admin, &mint, &p);
        let close_after = now(&svm) + DAY;
        send(&mut svm, &[activate_ix(&admin.pubkey(), &asset, &mint, &p, 100, close_after)], &[&admin]).unwrap()
    };
    println!("activation compute units: sealed-collection piece {units}, bare piece {bare_units}");
    assert!(units < 200_000, "fits the default compute budget");
    assert_eq!(asset_owner(&pilot.svm, &art.asset), pilot.p.bin, "the Bin PDA holds the piece");
    assert_eq!(update_authority(&pilot.svm, &art.asset), UpdateAuthority::Collection(art.collection), "it stays in its collection");

    // A retirement pays out the whole budget, which opens redemption.
    let alice = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 100);
    pilot.retire(&alice, &junk).unwrap();
    assert_eq!(pilot.campaign().unallocated, 0);

    // Without its collection, or with another one, nothing burns and nothing moves.
    let dave = Pubkey::new_unique();
    expect_error(pilot.redeem(&alice, &dave), "CollectionAccountMismatch");
    assert_eq!(pilot.balance(&alice.pubkey()), 100);
    let other = make_art(&mut pilot.svm, &pilot.admin.insecure_clone(), &alice.pubkey(), Shape::good(&alice.pubkey()));
    let wrong = with_collection(redeem_ix(&alice.pubkey(), &dave, &pilot.p, &art.asset, &pilot.mint), &other.collection);
    expect_error(send(&mut pilot.svm, &[wrong], &[&alice]), "CollectionAccountMismatch");
    assert_eq!(pilot.balance(&alice.pubkey()), 100);
    assert_eq!(asset_owner(&pilot.svm, &art.asset), pilot.p.bin);

    let redeem = with_collection(redeem_ix(&alice.pubkey(), &dave, &pilot.p, &art.asset, &pilot.mint), &art.collection);
    send(&mut pilot.svm, &[redeem], &[&alice]).unwrap();
    assert_eq!(asset_owner(&pilot.svm, &art.asset), dave, "delivered to the recipient");
    assert_eq!(update_authority(&pilot.svm, &art.asset), UpdateAuthority::Collection(art.collection), "still a member of its collection");
    assert_eq!(pilot.bin().status, BinStatus::Redeemed);
    assert_eq!(pilot.supply(), 0);
}

#[test]
fn a_sealed_piece_goes_back_to_its_recovery_recipient_with_its_collection() {
    // Closed before any retirement: nothing is outstanding, so the close returns the Bin (§4.5).
    let (mut pilot, art, activated) = activation(Shape::good, Some(its_collection));
    activated.unwrap();
    let admin = pilot.admin.insecure_clone();
    expect_error(pilot.close_by_admin(), "CollectionAccountMismatch");
    let close = with_collection(close_ix(&admin.pubkey(), &admin.pubkey(), &pilot.p, &art.asset, &pilot.mint), &art.collection);
    send(&mut pilot.svm, &[close], &[&admin]).unwrap();
    assert_eq!(asset_owner(&pilot.svm, &art.asset), admin.pubkey());
    assert_eq!(pilot.bin().status, BinStatus::Returned);

    // After a close with tokens out, return_unclaimed_bin takes them back once all are in the reserve.
    let (mut pilot, art, activated) = activation(Shape::good, Some(its_collection));
    activated.unwrap();
    let alice = pilot.user();
    let junk = pilot.permitted_junk(&alice.pubkey(), 40);
    pilot.retire(&alice, &junk).unwrap();
    pilot.close_by_admin().unwrap();
    let reserve = pilot.p.reserve(&pilot.mint);
    let give_back = anchor_spl::token::spl_token::instruction::transfer(
        &spl_token::ID,
        &get_associated_token_address(&alice.pubkey(), &pilot.mint),
        &reserve,
        &alice.pubkey(),
        &[],
        40,
    )
    .unwrap();
    send(&mut pilot.svm, &[give_back], &[&alice]).unwrap();
    let caller = pilot.user();
    expect_error(pilot.return_unclaimed(&caller), "CollectionAccountMismatch");
    let ret = with_collection(return_unclaimed_ix(&caller.pubkey(), &pilot.admin.pubkey(), &pilot.p, &art.asset, &pilot.mint), &art.collection);
    send(&mut pilot.svm, &[ret], &[&caller]).unwrap();
    assert_eq!(asset_owner(&pilot.svm, &art.asset), pilot.admin.pubkey());
    assert_eq!(update_authority(&pilot.svm, &art.asset), UpdateAuthority::Collection(art.collection));
}

#[test]
fn activation_refuses_a_collection_someone_still_holds() {
    let (pilot, art, result) = activation(|c| Shape { seal: false, ..Shape::good(c) }, Some(its_collection));
    expect_error(result, "CollectionNotSealed");
    assert_eq!(asset_owner(&pilot.svm, &art.asset), pilot.admin.pubkey());
}

#[test]
fn activation_refuses_a_missing_or_wrong_collection_account() {
    expect_error(activation(Shape::good, None).2, "CollectionAccountMismatch");
    // Another sealed collection, not the piece's.
    let (mut pilot, art, _) = activation(Shape::good, None);
    let admin = pilot.admin.insecure_clone();
    let other = make_art(&mut pilot.svm, &admin, &admin.pubkey(), Shape::good(&admin.pubkey()));
    let activate = with_collection(activate_ix(&admin.pubkey(), &art.asset, &pilot.mint, &pilot.p, 100, pilot.t0 + DAY), &other.collection);
    expect_error(send(&mut pilot.svm, &[activate], &[&admin]), "CollectionAccountMismatch");

    // A collection account for a bare asset, on a deployment of its own.
    let mut svm = setup();
    let admin = funded(&mut svm);
    let sealed = make_art(&mut svm, &admin, &admin.pubkey(), Shape::good(&admin.pubkey()));
    let bare = create_core_asset(&mut svm, &admin, &admin.pubkey(), "bare");
    let p = Pdas::for_asset(&bare);
    let mint = create_reward_mint(&mut svm, &admin, &p.campaign, MintSpec::good(100));
    init_config(&mut svm, &admin, &mint, &p);
    let activate = with_collection(activate_ix(&admin.pubkey(), &bare, &mint, &p, 100, now(&svm) + DAY), &sealed.collection);
    expect_error(send(&mut svm, &[activate], &[&admin]), "CollectionAccountMismatch");
    // Without it, the same bare asset activates as before.
    let close_after = now(&svm) + DAY;
    send(&mut svm, &[activate_ix(&admin.pubkey(), &bare, &mint, &p, 100, close_after)], &[&admin]).unwrap();
}

#[test]
fn activation_refuses_a_piece_whose_name_and_link_are_not_locked() {
    let unlocked = |c: &Pubkey| Shape { piece: vec![locked_piece().remove(0)], ..Shape::good(c) };
    expect_error(activation(unlocked, Some(its_collection)).2, "MetadataNotLocked");
}

#[test]
fn activation_refuses_what_could_still_stop_move_or_change_the_piece() {
    let address = |c: &Pubkey| Some(PluginAuthority::Address { address: *c });
    let refused: Vec<(&str, Box<dyn Fn(&Pubkey) -> Shape>)> = vec![
        ("royalties with a rule set", Box::new(|c| Shape { collection: vec![royalties(c, RuleSet::ProgramAllowList(vec![*c]))], ..Shape::good(c) })),
        ("an update delegate on the collection", Box::new(|c| {
            let mut shape = Shape::good(c);
            shape.collection.push(pair(Plugin::UpdateDelegate(UpdateDelegate { additional_delegates: vec![] }), Some(PluginAuthority::UpdateAuthority)));
            shape
        })),
        ("a permanent freeze on the collection", Box::new(|c| {
            let mut shape = Shape::good(c);
            shape.collection.push(pair(Plugin::PermanentFreezeDelegate(PermanentFreezeDelegate { frozen: false }), address(c)));
            shape
        })),
        ("traits held by an address", Box::new(move |c| Shape {
            piece: vec![
                pair(Plugin::Attributes(Attributes { attribute_list: vec![] }), address(c)),
                pair(Plugin::ImmutableMetadata(ImmutableMetadata {}), NONE),
            ],
            ..Shape::good(c)
        })),
        ("an external plugin on the collection", Box::new(|c| Shape {
            collection_external: vec![ExternalPluginAdapterInitInfo::AppData(AppDataInitInfo {
                init_plugin_authority: Some(PluginAuthority::UpdateAuthority),
                data_authority: PluginAuthority::UpdateAuthority,
                schema: Some(ExternalPluginAdapterSchema::Binary),
            })],
            ..Shape::good(c)
        })),
        ("an external plugin on the piece", Box::new(|c| Shape {
            piece_external: vec![ExternalPluginAdapterInitInfo::AppData(AppDataInitInfo {
                init_plugin_authority: Some(PluginAuthority::None),
                data_authority: PluginAuthority::None,
                schema: Some(ExternalPluginAdapterSchema::Binary),
            })],
            ..Shape::good(c)
        })),
    ];
    for (what, shape) in refused {
        let (pilot, art, result) = activation(shape, Some(its_collection));
        assert!(result.as_ref().is_err_and(|e| e.contains("PluginNotAllowed")), "{what}: {result:?}");
        assert_eq!(asset_owner(&pilot.svm, &art.asset), pilot.admin.pubkey(), "{what}: not moved");
    }
}

#[test]
fn activation_refuses_a_piece_its_owner_listed_after_sealing() {
    // A marketplace listing adds an owner-managed freeze; sealing does not stop its owner adding one.
    let mut svm = setup();
    let admin = funded(&mut svm);
    let art = make_art(&mut svm, &admin, &admin.pubkey(), Shape::good(&admin.pubkey()));
    let list = AddPluginV1Builder::new()
        .asset(art.asset)
        .collection(Some(art.collection))
        .payer(admin.pubkey())
        .authority(Some(admin.pubkey()))
        .plugin(Plugin::FreezeDelegate(FreezeDelegate { frozen: false }))
        .instruction();
    send(&mut svm, &[list], &[&admin]).unwrap();
    let p = Pdas::for_asset(&art.asset);
    let mint = create_reward_mint(&mut svm, &admin, &p.campaign, MintSpec::good(100));
    init_config(&mut svm, &admin, &mint, &p);
    let activate = with_collection(activate_ix(&admin.pubkey(), &art.asset, &mint, &p, 100, now(&svm) + DAY), &art.collection);
    expect_error(send(&mut svm, &[activate], &[&admin]), "PluginNotAllowed");
}
