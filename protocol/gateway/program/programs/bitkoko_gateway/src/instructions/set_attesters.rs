use anchor_lang::prelude::*;

use crate::error::GatewayError;
use crate::events::AttestersSet;
use crate::state::Config;
use crate::{validate_attesters, SEED_PREFIX};

/// The admin removes attesters or raises the threshold, at once: what a leaked or misbehaving key needs. Anything else
/// (a new key, a lower threshold) makes a false statement easier to sign, and goes through `propose_attesters` (§9).
#[derive(Accounts)]
pub struct SetAttesters<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [SEED_PREFIX, b"config"], bump = config.bump, has_one = admin @ GatewayError::NotAdmin)]
    pub config: Account<'info, Config>,
}

/// Every key is already an attester and no fewer must sign: whoever can reach the new threshold could reach the old one.
pub fn only_tightens(config: &Config, attesters: &[[u8; 32]], threshold: u8) -> bool {
    threshold >= config.threshold && attesters.iter().all(|key| config.attesters.contains(key))
}

/// A new epoch: a statement recorded under the set before is used only if this set records it again (§4).
pub fn replace_attesters(config: &mut Config, attesters: Vec<[u8; 32]>, threshold: u8) -> Result<()> {
    config.attesters = attesters;
    config.threshold = threshold;
    config.attester_epoch = config.attester_epoch.checked_add(1).ok_or(error!(GatewayError::BadAttesterSet))?;
    emit!(AttestersSet { threshold, attesters: config.attesters.len() as u8 });
    Ok(())
}

pub fn handler(ctx: Context<SetAttesters>, attesters: Vec<[u8; 32]>, threshold: u8) -> Result<()> {
    let config = &mut ctx.accounts.config;
    validate_attesters(&attesters, threshold, &config.genesis_hash)?;
    require!(only_tightens(config, &attesters, threshold), GatewayError::AttesterChangeMustWait);
    replace_attesters(config, attesters, threshold)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_removing_keys_or_asking_for_more_signatures_needs_no_wait() {
        let config = Config {
            admin: Pubkey::default(),
            genesis_hash: [9; 32],
            attesters: vec![[1; 32], [2; 32], [3; 32], [4; 32]],
            threshold: 2,
            attester_epoch: 0,
            release_delay: 0,
            claim_window: 0,
            bump: 0,
        };
        let allowed = |keys: &[u8], threshold: u8| only_tightens(&config, &keys.iter().map(|k| [*k; 32]).collect::<Vec<_>>(), threshold);
        assert!(allowed(&[1, 2, 3, 4], 2)); // the same set
        assert!(allowed(&[4, 1], 2)); // keys removed
        assert!(allowed(&[1, 2, 3], 3)); // more must sign
        assert!(!allowed(&[1, 2, 3, 4], 1)); // fewer must sign
        assert!(!allowed(&[1, 2, 3, 4, 5], 2)); // a new key
        assert!(!allowed(&[1, 5], 2)); // one swapped for another
        assert!(!allowed(&[1, 2, 3, 4, 5], 5)); // a new key, even when all must sign
    }
}
