use anchor_lang::prelude::*;

use crate::error::GatewayError;
use crate::events::AttestersSet;
use crate::state::Config;
use crate::{validate_attesters, SEED_PREFIX};

/// The admin replaces the attester set and threshold (rotation, or removing a compromised key).
#[derive(Accounts)]
pub struct SetAttesters<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [SEED_PREFIX, b"config"], bump = config.bump, has_one = admin @ GatewayError::NotAdmin)]
    pub config: Account<'info, Config>,
}

pub fn handler(ctx: Context<SetAttesters>, attesters: Vec<[u8; 32]>, threshold: u8) -> Result<()> {
    validate_attesters(&attesters, threshold)?;
    let config = &mut ctx.accounts.config;
    config.attesters = attesters;
    config.threshold = threshold;
    config.attester_epoch = config.attester_epoch.checked_add(1).ok_or(error!(GatewayError::BadAttesterSet))?;
    emit!(AttestersSet { threshold, attesters: config.attesters.len() as u8 });
    Ok(())
}
