//! §4.8: withdraws an unused token permit, as `revoke_permit` does for a `Permit`.

use anchor_lang::prelude::*;

use crate::error::BinsError;
use crate::events::PermitRevoked;
use crate::state::{Config, TokenPermit};
use crate::SEED_PREFIX;

#[derive(Accounts)]
pub struct RevokeTokenPermit<'info> {
    pub admin: Signer<'info>,
    #[account(
        seeds = [SEED_PREFIX, b"config"],
        bump = config.bump,
        has_one = admin @ BinsError::NotAdmin
    )]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"token-permit", permit.campaign.as_ref(), permit.mint.as_ref(), permit.owner.as_ref(), &permit.revision.to_le_bytes()],
        bump = permit.bump
    )]
    pub permit: Account<'info, TokenPermit>,
}

/// Works while intake is paused and after the campaign closes.
pub fn handler(ctx: Context<RevokeTokenPermit>) -> Result<()> {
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
