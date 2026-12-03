//! §4.3: withdraws an unused permit. It stays on-chain, revoked; `replace_permit` can issue the
//! next revision later.

use anchor_lang::prelude::*;

use crate::error::BinsError;
use crate::events::PermitRevoked;
use crate::state::{Config, Permit};
use crate::SEED_PREFIX;

#[derive(Accounts)]
pub struct RevokePermit<'info> {
    pub admin: Signer<'info>,
    #[account(
        seeds = [SEED_PREFIX, b"config"],
        bump = config.bump,
        has_one = admin @ BinsError::NotAdmin
    )]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"permit", permit.campaign.as_ref(), permit.source_asset.as_ref(), &permit.revision.to_le_bytes()],
        bump = permit.bump
    )]
    pub permit: Account<'info, Permit>,
}

/// Works while intake is paused and after the campaign closes: revoking only ever stops a payout.
pub fn handler(ctx: Context<RevokePermit>) -> Result<()> {
    let permit = &mut ctx.accounts.permit;
    require!(!permit.used, BinsError::PermitUsed);
    require!(!permit.revoked, BinsError::PermitRevoked);
    permit.revoked = true;
    emit!(PermitRevoked {
        permit: permit.key(),
        replaced_by: None,
    });
    Ok(())
}
