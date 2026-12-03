//! Metaplex Core asset checks (§4.1), and the migrated-artwork profile for the Bin's asset
//! (docs/BINS-MIGRATED-ARTWORK-PROFILE.md).

use anchor_lang::prelude::*;
use mpl_core::accounts::{BaseAssetV1, BaseCollectionV1, PluginHeaderV1};
use mpl_core::types::{Key, Plugin, PluginAuthority, PluginType, RuleSet, UpdateAuthority};
use mpl_core::{DataBlob, PluginRegistryV1Safe};

use crate::error::BinsError;

/// Reads a Core asset and requires the v0 profile: no plugins, no external plugins, no collection.
///
/// A Core asset with plugins stores a plugin header after the base asset, so "no plugins" is
/// checked as "no bytes after the base asset" rather than by parsing the plugin registry.
pub fn read_supported_asset(info: &AccountInfo) -> Result<BaseAssetV1> {
    require_keys_eq!(*info.owner, mpl_core::ID, BinsError::NotCoreAsset);
    let data = info.try_borrow_data()?;
    let asset = BaseAssetV1::from_bytes(&data).map_err(|_| error!(BinsError::NotCoreAsset))?;
    require!(asset.key == Key::AssetV1, BinsError::NotCoreAsset);
    require!(
        data.len() == base_asset_len(&asset),
        BinsError::UnsupportedAssetProfile
    );
    require!(
        !matches!(asset.update_authority, UpdateAuthority::Collection(_)),
        BinsError::UnsupportedAssetProfile
    );
    Ok(asset)
}

/// Borsh length of a `BaseAssetV1` with exactly these field values.
fn base_asset_len(asset: &BaseAssetV1) -> usize {
    let update_authority = match asset.update_authority {
        UpdateAuthority::None => 1,
        UpdateAuthority::Address(_) | UpdateAuthority::Collection(_) => 1 + 32,
    };
    let seq = match asset.seq {
        None => 1,
        Some(_) => 1 + 8,
    };
    1 + 32 + update_authority + 4 + asset.name.len() + 4 + asset.uri.len() + seq
}

/// Core leaves a burned asset's account in place, emptied to its `Uninitialized` key, so that
/// the address cannot be re-created. Accept that state, or an account Core fully emptied.
pub fn is_burned(info: &AccountInfo) -> Result<bool> {
    let data = info.try_borrow_data()?;
    Ok(data.len() <= 1 && data.iter().all(|b| *b == Key::Uninitialized as u8))
}

/// GATEWAY-SPEC §8: sha256("bitkoko/sealed-authority/v1") read as a key. It is off the curve, so nobody can sign as
/// it: a collection handed to it can never be changed, added to or given away again.
pub const SEALED_AUTHORITY: Pubkey = pubkey!("6aGDizjvzL3tU286NaHCpBxfoDUzTgmB4mt8mRycRFdr");

/// The vaulted artwork, in one of the two shapes Bins takes (docs/BINS-MIGRATED-ARTWORK-PROFILE.md §3, §4).
pub struct VaultAsset {
    pub base: BaseAssetV1,
    /// The sealed collection it is a member of; `None` for a bare asset.
    pub collection: Option<Pubkey>,
}

/// Reads the Bin's asset and requires one of the two profiles Bins vaults:
/// - **bare** (§4.1, unchanged): no plugins, no external plugins, no collection; `collection` must be `None`.
/// - **a member of a sealed collection** (the migrated-artwork profile, option A): `collection` is that collection's
///   account, its update authority is the sealed authority, and the asset and the collection carry only plugins that
///   nobody can use to stop, move, freeze or change the artwork. The asset's name and link must be locked.
///
/// Fails closed: a plugin type this build does not know, an external plugin of any kind, or a plugin held by anyone
/// but the (sealed) update authority is refused.
pub fn read_vault_asset(info: &AccountInfo, collection: Option<&AccountInfo>) -> Result<VaultAsset> {
    require_keys_eq!(*info.owner, mpl_core::ID, BinsError::NotCoreAsset);
    let data = info.try_borrow_data()?;
    let base = BaseAssetV1::from_bytes(&data).map_err(|_| error!(BinsError::NotCoreAsset))?;
    require!(base.key == Key::AssetV1, BinsError::NotCoreAsset);
    match base.update_authority {
        UpdateAuthority::Collection(member_of) => {
            let collection = collection.ok_or(error!(BinsError::CollectionAccountMismatch))?;
            require_keys_eq!(*collection.key, member_of, BinsError::CollectionAccountMismatch);
            require_sealed_collection(collection)?;
            let plugins = plugin_registry(&data, base_asset_len(&base))?;
            require!(
                plugins.as_ref().is_some_and(|r| r.registry.iter().any(|p| p.plugin_type == PluginType::ImmutableMetadata as u8)),
                BinsError::MetadataNotLocked
            );
            if let Some(registry) = plugins {
                require_allowed_plugins(&data, &registry, &ASSET_PLUGINS)?;
            }
            Ok(VaultAsset { base, collection: Some(member_of) })
        }
        _ => {
            require!(collection.is_none(), BinsError::CollectionAccountMismatch);
            require!(data.len() == base_asset_len(&base), BinsError::UnsupportedAssetProfile);
            Ok(VaultAsset { base, collection: None })
        }
    }
}

/// Before the Bin moves: its collection's account is passed exactly when the asset is in one, and
/// is that one. Core would refuse the transfer anyway; this says why, and before any token burns.
pub fn require_collection_account(info: &AccountInfo, collection: Option<&AccountInfo>) -> Result<()> {
    let data = info.try_borrow_data()?;
    let base = BaseAssetV1::from_bytes(&data).map_err(|_| error!(BinsError::NotCoreAsset))?;
    match (base.update_authority, collection) {
        (UpdateAuthority::Collection(member_of), Some(collection)) => {
            require_keys_eq!(*collection.key, member_of, BinsError::CollectionAccountMismatch)
        }
        (UpdateAuthority::Collection(_), None) | (_, Some(_)) => return err!(BinsError::CollectionAccountMismatch),
        _ => {}
    }
    Ok(())
}

/// The built-in plugins the profile takes on the asset (§3). Royalties only with no rule set.
const ASSET_PLUGINS: [PluginType; 6] = [
    PluginType::Attributes,
    PluginType::ImmutableMetadata,
    PluginType::VerifiedCreators,
    PluginType::Edition,
    PluginType::AddBlocker,
    PluginType::Royalties,
];
/// The built-in plugins the profile takes on the collection (§3). No UpdateDelegate, nothing permanent.
const COLLECTION_PLUGINS: [PluginType; 5] = [
    PluginType::Attributes,
    PluginType::VerifiedCreators,
    PluginType::MasterEdition,
    PluginType::AddBlocker,
    PluginType::Royalties,
];

/// The collection is a Core collection handed to the sealed authority, carrying only the profile's plugins.
fn require_sealed_collection(info: &AccountInfo) -> Result<()> {
    require_keys_eq!(*info.owner, mpl_core::ID, BinsError::NotCoreAsset);
    let data = info.try_borrow_data()?;
    let base = BaseCollectionV1::from_bytes(&data).map_err(|_| error!(BinsError::NotCoreAsset))?;
    require!(base.key == Key::CollectionV1, BinsError::NotCoreAsset);
    require_keys_eq!(base.update_authority, SEALED_AUTHORITY, BinsError::CollectionNotSealed);
    if let Some(registry) = plugin_registry(&data, base.len())? {
        require_allowed_plugins(&data, &registry, &COLLECTION_PLUGINS)?;
    }
    Ok(())
}

/// The account's plugin registry, or `None` when nothing follows its base record.
fn plugin_registry(data: &[u8], base_len: usize) -> Result<Option<PluginRegistryV1Safe>> {
    if data.len() == base_len {
        return Ok(None);
    }
    let unreadable = || error!(BinsError::UnsupportedAssetProfile);
    let header = PluginHeaderV1::from_bytes(data.get(base_len..).ok_or_else(unreadable)?).map_err(|_| unreadable())?;
    require!(header.key == Key::PluginHeaderV1, BinsError::UnsupportedAssetProfile);
    let at = usize::try_from(header.plugin_registry_offset).map_err(|_| unreadable())?;
    let registry = PluginRegistryV1Safe::from_bytes(data.get(at..).ok_or_else(unreadable)?).map_err(|_| unreadable())?;
    Ok(Some(registry))
}

/// Every plugin is one of `allowed`, held by nobody or by the (sealed) update authority; Royalties carry no rule set;
/// there is no external plugin at all.
fn require_allowed_plugins(data: &[u8], registry: &PluginRegistryV1Safe, allowed: &[PluginType]) -> Result<()> {
    require!(registry.external_registry.is_empty(), BinsError::PluginNotAllowed);
    for record in &registry.registry {
        // `PluginRegistryV1Safe` keeps a type this build does not know as its number; it matches nothing here.
        require!(
            allowed.iter().any(|t| t.clone() as u8 == record.plugin_type),
            BinsError::PluginNotAllowed
        );
        require!(
            matches!(record.authority, PluginAuthority::None | PluginAuthority::UpdateAuthority),
            BinsError::PluginNotAllowed
        );
        if record.plugin_type == PluginType::Royalties as u8 {
            let at = usize::try_from(record.offset).map_err(|_| error!(BinsError::PluginNotAllowed))?;
            let plugin = Plugin::deserialize(&mut data.get(at..).ok_or(error!(BinsError::PluginNotAllowed))?)
                .map_err(|_| error!(BinsError::PluginNotAllowed))?;
            match plugin {
                Plugin::Royalties(royalties) => require!(royalties.rule_set == RuleSet::None, BinsError::PluginNotAllowed),
                _ => return err!(BinsError::PluginNotAllowed),
            }
        }
    }
    Ok(())
}
