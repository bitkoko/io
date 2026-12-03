//! §4.8: corrects an unused token permit, as `replace_permit` does for a `Permit`. The mint and
//! owner stay; the amount, reward, deadline and terms may change. A different owner gets a permit
//! of their own (`create_token_permit`).

use anchor_lang::prelude::*;
use anchor_spl::token::Mint;

use crate::error::BinsError;
use crate::events::PermitRevoked;
use crate::instructions::create_token_permit::{issue_tokens, require_can_issue_tokens};
use crate::state::{Bin, Campaign, Config, TokenPermit};
use crate::SEED_PREFIX;

#[derive(Accounts)]
pub struct ReplaceTokenPermit<'info> {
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
    /// Checked again, as at creation: it may have become an NFT's mint since.
    pub mint: Account<'info, Mint>,
    /// The latest revision for this owner and mint. It may already be revoked.
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"token-permit", campaign.key().as_ref(), mint.key().as_ref(), old_permit.owner.as_ref(), &old_permit.revision.to_le_bytes()],
        bump = old_permit.bump
    )]
    pub old_permit: Account<'info, TokenPermit>,
    #[account(
        init,
        payer = admin,
        space = 8 + TokenPermit::INIT_SPACE,
        seeds = [SEED_PREFIX, b"token-permit", campaign.key().as_ref(), mint.key().as_ref(), old_permit.owner.as_ref(), &old_permit.revision.wrapping_add(1).to_le_bytes()],
        bump
    )]
    pub permit: Account<'info, TokenPermit>,
    pub system_program: Program<'info, System>,
}

pub fn handler(
    ctx: Context<ReplaceTokenPermit>,
    amount: u64,
    reward: u64,
    deadline: i64,
    terms_hash: [u8; 32],
) -> Result<()> {
    let accounts = &ctx.accounts;
    require!(!accounts.old_permit.used, BinsError::PermitUsed);
    let mint = accounts.mint.key();
    require_can_issue_tokens(
        &accounts.config,
        &accounts.bin,
        &accounts.campaign,
        &mint,
        &accounts.mint,
        amount,
        reward,
        deadline,
    )?;
    let revision = accounts
        .old_permit
        .revision
        .checked_add(1)
        .ok_or(BinsError::MathOverflow)?;
    let (campaign, owner) = (accounts.campaign.key(), accounts.old_permit.owner);
    let (old_key, new_key) = (accounts.old_permit.key(), accounts.permit.key());

    let accounts = &mut *ctx.accounts;
    accounts.old_permit.revoked = true;
    emit!(PermitRevoked {
        permit: old_key,
        replaced_by: Some(new_key),
    });
    issue_tokens(
        &mut accounts.permit,
        ctx.bumps.permit,
        campaign,
        mint,
        owner,
        amount,
        reward,
        deadline,
        terms_hash,
        revision,
    );
    Ok(())
}
