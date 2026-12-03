// Each module exports its own `handler`; lib.rs always calls them by module path.
#![allow(ambiguous_glob_reexports)]


pub mod add_metadata_set;
pub mod add_source;
pub mod claim_migration;
pub mod close_route;
pub mod init_config;
pub mod record_statement;
pub mod register_route;
pub mod reserve_migration;
pub mod seal_route;
pub mod set_attesters;
pub mod set_route_paused;
pub mod settle_migration;

pub use add_metadata_set::*;
pub use add_source::*;
pub use claim_migration::*;
pub use close_route::*;
pub use init_config::*;
pub use record_statement::*;
pub use register_route::*;
pub use reserve_migration::*;
pub use seal_route::*;
pub use set_attesters::*;
pub use set_route_paused::*;
pub use settle_migration::*;

use anchor_lang::prelude::*;

use crate::error::GatewayError;
use crate::MAX_ATTESTERS;

/// 1 to 10 distinct, non-zero keys, and a threshold from 1 to their number.
pub fn validate_attesters(attesters: &[[u8; 32]], threshold: u8) -> Result<()> {
    require!(!attesters.is_empty() && attesters.len() <= MAX_ATTESTERS, GatewayError::BadAttesterSet);
    require!(threshold >= 1 && threshold as usize <= attesters.len(), GatewayError::BadAttesterSet);
    for (i, key) in attesters.iter().enumerate() {
        require!(*key != [0u8; 32] && !attesters[..i].contains(key), GatewayError::BadAttesterSet);
    }
    Ok(())
}
