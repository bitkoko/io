use anchor_lang::prelude::*;

use crate::error::BinsError;
use crate::events::IntakePauseSet;
use crate::state::Config;
use crate::SEED_PREFIX;

#[derive(Accounts)]
pub struct SetPause<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"config"],
        bump = config.bump,
        has_one = admin @ BinsError::NotAdmin
    )]
    pub config: Account<'info, Config>,
}

pub fn handler(ctx: Context<SetPause>, paused: bool) -> Result<()> {
    ctx.accounts.config.intake_paused = paused;
    emit!(IntakePauseSet { paused });
    Ok(())
}
