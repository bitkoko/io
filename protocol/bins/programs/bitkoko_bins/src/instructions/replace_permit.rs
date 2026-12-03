//! §4.3: corrects an unused permit. The old revision is revoked and a new one, at the next
//! revision's address, carries the new terms. A transaction prepared against the old permit
//! names the old address, so it fails instead of taking the new terms.

use anchor_lang::prelude::*;

use crate::error::BinsError;
use crate::events::PermitRevoked;
use crate::instructions::create_permit::{issue, require_can_issue};
use crate::state::{Bin, Campaign, Config, Permit};
use crate::SEED_PREFIX;

#[derive(Accounts)]
pub struct ReplacePermit<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        seeds = [SEED_PREFIX, b"config"],
        bump = config.bump,
        has_one = admin @ BinsError::NotAdmin
    )]
    pub config: Account<'info, Config>,
    #[account(
        seeds = [SEED_PREFIX, b"bin", bin.asset.as_ref()],
        bump = bin.bump,
        constraint = bin.key() == config.bin @ BinsError::WrongBin
    )]
    pub bin: Account<'info, Bin>,
    #[account(
        seeds = [SEED_PREFIX, b"campaign", bin.key().as_ref()],
        bump = campaign.bump
    )]
    pub campaign: Account<'info, Campaign>,
    /// CHECK: the source of `old_permit`, which its seeds check.
    pub source_asset: UncheckedAccount<'info>,
    /// The latest revision: the next one's address must still be free. It may already be revoked.
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"permit", campaign.key().as_ref(), source_asset.key().as_ref(), &old_permit.revision.to_le_bytes()],
        bump = old_permit.bump
    )]
    pub old_permit: Account<'info, Permit>,
    #[account(
        init,
        payer = admin,
        space = 8 + Permit::INIT_SPACE,
        seeds = [SEED_PREFIX, b"permit", campaign.key().as_ref(), source_asset.key().as_ref(), &old_permit.revision.wrapping_add(1).to_le_bytes()],
        bump
    )]
    pub permit: Account<'info, Permit>,
    pub system_program: Program<'info, System>,
}

pub fn handler(
    ctx: Context<ReplacePermit>,
    owner: Pubkey,
    reward: u64,
    deadline: i64,
    terms_hash: [u8; 32],
) -> Result<()> {
    let accounts = &ctx.accounts;
    require!(!accounts.old_permit.used, BinsError::PermitUsed);
    require_can_issue(&accounts.config, &accounts.bin, &accounts.campaign, reward, deadline)?;
    let revision = accounts
        .old_permit
        .revision
        .checked_add(1)
        .ok_or(BinsError::MathOverflow)?;
    let (campaign, source_asset) = (accounts.campaign.key(), accounts.source_asset.key());
    let (old_key, new_key) = (accounts.old_permit.key(), accounts.permit.key());

    let accounts = &mut *ctx.accounts;
    accounts.old_permit.revoked = true;
    emit!(PermitRevoked {
        permit: old_key,
        replaced_by: Some(new_key),
    });
    issue(
        &mut accounts.permit,
        ctx.bumps.permit,
        campaign,
        source_asset,
        owner,
        reward,
        deadline,
        terms_hash,
        revision,
    );
    Ok(())
}
