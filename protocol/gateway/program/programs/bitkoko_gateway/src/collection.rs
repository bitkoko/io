//! §8: the shape a route's Core collection must have, read straight from its account.
//!
//! The registry is parsed with Core's "safe" types, which keep plugin types this crate does not know. Any
//! plugin other than the three allowed, and any external plugin adapter, is refused, so a plugin added to Core
//! after this was written cannot slip through. `routeCollectionStatus` in `src/migration/route-collection.ts`
//! is the same check, off chain.

use anchor_lang::prelude::*;
use mpl_core::accounts::{BaseCollectionV1, PluginHeaderV1};
use mpl_core::types::{Key, Plugin, PluginAuthority, PluginType, RuleSet};
use mpl_core::PluginRegistryV1Safe;

use crate::error::GatewayError;

pub struct RouteCollection {
    pub name: String,
    pub uri: String,
    /// Basis points and the only creator, or None when the collection has no Royalties plugin.
    pub royalties: Option<(u16, Pubkey)>,
}

fn base_len(base: &BaseCollectionV1) -> usize {
    1 + 32 + 4 + base.name.len() + 4 + base.uri.len() + 4 + 4
}

fn registry(data: &[u8], base: &BaseCollectionV1) -> Result<PluginRegistryV1Safe> {
    let len = base_len(base);
    require!(data.len() > len, GatewayError::CollectionShape);
    let header = PluginHeaderV1::from_bytes(&data[len..]).map_err(|_| error!(GatewayError::CollectionShape))?;
    let offset = header.plugin_registry_offset as usize;
    require!(offset < data.len(), GatewayError::CollectionShape);
    PluginRegistryV1Safe::from_bytes(&data[offset..]).map_err(|_| error!(GatewayError::CollectionShape))
}

fn load(info: &AccountInfo) -> Result<(BaseCollectionV1, PluginRegistryV1Safe)> {
    require_keys_eq!(*info.owner, mpl_core::ID, GatewayError::NotCoreCollection);
    let data = info.try_borrow_data()?;
    let base = BaseCollectionV1::from_bytes(&data).map_err(|_| error!(GatewayError::NotCoreCollection))?;
    require!(base.key == Key::CollectionV1, GatewayError::NotCoreCollection);
    let registry = registry(&data, &base)?;
    Ok((base, registry))
}

/// At `register_route`: a new collection whose update authority is this route, holding exactly Royalties
/// (optional, locked, one creator, no rule set) and a locked AddBlocker. Nothing else: no Update Delegate, since any
/// delegate could mint or change the collection, and no external plugin adapter.
///
/// The route, not the creator, holds the update authority until it is sealed. Core lets whoever holds it remove any
/// delegate or attach an Oracle that vetoes transfers, either of which would strand a retirement made before the
/// creator closed the route (Codex review G3). Only this program can act as the route, and it has no instruction
/// that changes the collection except `seal_route`, after the claim window.
pub fn read_route_collection(info: &AccountInfo, route: &Pubkey) -> Result<RouteCollection> {
    let (base, registry) = load(info)?;
    require!(base.num_minted == 0 && base.current_size == 0, GatewayError::CollectionAlreadyMinted);
    require!(registry.external_registry.is_empty(), GatewayError::CollectionShape);
    require_keys_eq!(base.update_authority, *route, GatewayError::WrongCollectionAuthority);

    let data = info.try_borrow_data()?;
    let (mut blocker, mut royalties) = (false, None);
    for record in &registry.registry {
        let offset = record.offset as usize;
        require!(offset < data.len(), GatewayError::CollectionShape);
        let plugin = Plugin::deserialize(&mut &data[offset..]).map_err(|_| error!(GatewayError::CollectionShape))?;
        match (record.plugin_type, plugin) {
            (t, Plugin::AddBlocker(_)) if t == PluginType::AddBlocker as u8 => {
                require!(record.authority == PluginAuthority::None && !blocker, GatewayError::CollectionShape);
                blocker = true;
            }
            (t, Plugin::Royalties(r)) if t == PluginType::Royalties as u8 => {
                require!(record.authority == PluginAuthority::None && royalties.is_none(), GatewayError::CollectionShape);
                require!(r.rule_set == RuleSet::None, GatewayError::CollectionShape);
                require!(r.creators.len() == 1 && r.creators[0].percentage == 100, GatewayError::CollectionShape);
                require!(r.basis_points > 0 && r.basis_points <= 10_000, GatewayError::CollectionShape);
                royalties = Some((r.basis_points, r.creators[0].address));
            }
            _ => return err!(GatewayError::CollectionShape),
        }
    }
    require!(blocker, GatewayError::CollectionShape);
    Ok(RouteCollection { name: base.name, uri: base.uri, royalties })
}

/// At every claim: the route still holds the collection (it is not sealed), and no external plugin adapter is
/// attached, because an Oracle on the collection can veto every transfer of its pieces (§8). With the route as
/// update authority nobody can attach one; the check stays as a second line.
pub fn require_mintable(info: &AccountInfo, route: &Pubkey) -> Result<()> {
    let (base, registry) = load(info)?;
    require_keys_eq!(base.update_authority, *route, GatewayError::RouteSealed);
    require!(registry.external_registry.is_empty(), GatewayError::TransferVetoAttached);
    Ok(())
}
