// Each module exports its own `handler`; lib.rs always calls them by module path.
#![allow(ambiguous_glob_reexports)]


pub mod add_metadata_set;
pub mod add_source;
pub mod change_attesters;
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
pub use change_attesters::*;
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
use crate::{MAINNET_GENESIS, MAX_ATTESTERS, MIN_MAINNET_THRESHOLD};

/// 1 to 10 distinct, non-zero keys, and a threshold from 1 to their number; on mainnet from 2, so that no single
/// attester's key can prove a retirement.
pub fn validate_attesters(attesters: &[[u8; 32]], threshold: u8, genesis_hash: &[u8; 32]) -> Result<()> {
    require!(!attesters.is_empty() && attesters.len() <= MAX_ATTESTERS, GatewayError::BadAttesterSet);
    require!(threshold >= 1 && threshold as usize <= attesters.len(), GatewayError::BadAttesterSet);
    require!(*genesis_hash != MAINNET_GENESIS.to_bytes() || threshold >= MIN_MAINNET_THRESHOLD, GatewayError::MainnetThresholdTooLow);
    for (i, key) in attesters.iter().enumerate() {
        require!(*key != [0u8; 32] && !attesters[..i].contains(key), GatewayError::BadAttesterSet);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mainnet_needs_two_attesters_to_sign() {
        let keys = [[1u8; 32], [2; 32], [3; 32]];
        let mainnet = MAINNET_GENESIS.to_bytes();
        let devnet = [9u8; 32];
        assert_eq!(validate_attesters(&keys, 1, &mainnet), Err(error!(GatewayError::MainnetThresholdTooLow)));
        assert!(validate_attesters(&keys, 2, &mainnet).is_ok());
        assert!(validate_attesters(&keys, 1, &devnet).is_ok());
        // One attester cannot reach a threshold of two.
        assert_eq!(validate_attesters(&keys[..1], 2, &mainnet), Err(error!(GatewayError::BadAttesterSet)));
        assert_eq!(validate_attesters(&[[1; 32], [1; 32]], 2, &mainnet), Err(error!(GatewayError::BadAttesterSet)));
        assert_eq!(validate_attesters(&[[1; 32], [0; 32]], 2, &mainnet), Err(error!(GatewayError::BadAttesterSet)));
    }
}
