//! Adding an attester or lowering the threshold waits in public (GATEWAY-SPEC §9): the admin proposes it, anyone sees it
//! on chain, and it can take effect only after the claim window, at least seven days on mainnet. So the admin needs no
//! time lock of its own, and a pause stays immediate, while whoever steals the admin cannot sign a false retirement that day.

use anchor_lang::prelude::*;

use crate::error::GatewayError;
use crate::events::{AttesterChangeCancelled, AttesterChangeProposed};
use crate::instructions::set_attesters::replace_attesters;
use crate::state::{AttesterChange, Config};
use crate::{validate_attesters, SEED_PREFIX};

/// One change waits at a time: to propose another, or to start its wait again, cancel it first.
#[derive(Accounts)]
pub struct ProposeAttesters<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [SEED_PREFIX, b"config"], bump = config.bump, has_one = admin @ GatewayError::NotAdmin)]
    pub config: Account<'info, Config>,
    #[account(init, payer = admin, space = 8 + AttesterChange::INIT_SPACE, seeds = [SEED_PREFIX, b"attester-change"], bump)]
    pub change: Account<'info, AttesterChange>,
    pub system_program: Program<'info, System>,
}

pub fn propose(ctx: Context<ProposeAttesters>, attesters: Vec<[u8; 32]>, threshold: u8) -> Result<()> {
    let config = &ctx.accounts.config;
    validate_attesters(&attesters, threshold, &config.genesis_hash)?;
    let effective_at = Clock::get()?.unix_timestamp.checked_add(config.claim_window).ok_or(error!(GatewayError::ClaimWindowTooShort))?;
    let change = &mut ctx.accounts.change;
    change.attesters = attesters;
    change.threshold = threshold;
    change.attester_epoch = config.attester_epoch;
    change.effective_at = effective_at;
    change.bump = ctx.bumps.change;
    emit!(AttesterChangeProposed { threshold, attesters: change.attesters.clone(), effective_at });
    Ok(())
}

#[derive(Accounts)]
pub struct CancelAttesterChange<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [SEED_PREFIX, b"config"], bump = config.bump, has_one = admin @ GatewayError::NotAdmin)]
    pub config: Account<'info, Config>,
    #[account(mut, close = admin, seeds = [SEED_PREFIX, b"attester-change"], bump = change.bump)]
    pub change: Account<'info, AttesterChange>,
}

pub fn cancel(ctx: Context<CancelAttesterChange>) -> Result<()> {
    emit!(AttesterChangeCancelled { effective_at: ctx.accounts.change.effective_at });
    Ok(())
}

/// Anyone, once the wait is over. The rent goes back to the admin, who paid it.
#[derive(Accounts)]
pub struct ApplyAttesters<'info> {
    #[account(mut, seeds = [SEED_PREFIX, b"config"], bump = config.bump, has_one = admin @ GatewayError::NotAdmin)]
    pub config: Account<'info, Config>,
    /// CHECK: the admin the Config names; it only receives the rent.
    #[account(mut)]
    pub admin: UncheckedAccount<'info>,
    #[account(mut, close = admin, seeds = [SEED_PREFIX, b"attester-change"], bump = change.bump)]
    pub change: Account<'info, AttesterChange>,
}

pub fn apply(ctx: Context<ApplyAttesters>) -> Result<()> {
    let change = &ctx.accounts.change;
    let config = &mut ctx.accounts.config;
    // A key removed while this waited must not come back with it: the admin proposes again, against the set as it is now.
    require!(change.attester_epoch == config.attester_epoch, GatewayError::AttesterChangeOutdated);
    require!(Clock::get()?.unix_timestamp >= change.effective_at, GatewayError::AttesterChangeMustWait);
    replace_attesters(config, change.attesters.clone(), change.threshold)
}
