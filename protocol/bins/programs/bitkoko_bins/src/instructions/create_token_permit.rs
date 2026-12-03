use anchor_lang::prelude::*;
use anchor_spl::token::Mint;

use crate::error::BinsError;
use crate::events::TokenPermitCreated;
use crate::instructions::create_permit::FIRST_REVISION;
use crate::instructions::retire_tokens::is_metadata_edition_mint;
use crate::state::{Bin, BinStatus, Campaign, CampaignStatus, Config, TokenPermit};
use crate::SEED_PREFIX;

#[derive(Accounts)]
#[instruction(owner: Pubkey)]
pub struct CreateTokenPermit<'info> {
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
    /// A legacy SPL Token mint (Token-2022 is not accepted), other than the reward mint and not a
    /// Token Metadata NFT's mint.
    pub mint: Account<'info, Mint>,
    /// Revision 0: one chain of permits per owner and mint per campaign.
    #[account(
        init,
        payer = admin,
        space = 8 + TokenPermit::INIT_SPACE,
        seeds = [SEED_PREFIX, b"token-permit", campaign.key().as_ref(), mint.key().as_ref(), owner.as_ref(), &FIRST_REVISION],
        bump
    )]
    pub permit: Account<'info, TokenPermit>,
    pub system_program: Program<'info, System>,
}

/// §4.8's checks on the terms and the mint, shared by `replace_token_permit`.
#[allow(clippy::too_many_arguments)]
pub fn require_can_issue_tokens(
    config: &Config,
    bin: &Bin,
    campaign: &Campaign,
    mint_key: &Pubkey,
    mint: &Mint,
    amount: u64,
    reward: u64,
    deadline: i64,
) -> Result<()> {
    // The order of create_permit's checks, with the amount's before the reward's.
    require!(!config.intake_paused, BinsError::IntakePaused);
    require!(bin.status == BinStatus::Active, BinsError::BinNotActive);
    require!(campaign.status == CampaignStatus::Active, BinsError::CampaignNotActive);
    require!(amount > 0, BinsError::ZeroAmount);
    require!(reward > 0, BinsError::ZeroReward);
    require!(deadline > Clock::get()?.unix_timestamp, BinsError::DeadlineInPast);
    require_keys_neq!(*mint_key, config.reward_mint, BinsError::RewardMintNotRetirable);
    require!(
        !is_metadata_edition_mint(mint_key, mint),
        BinsError::NftNotRetirableAsTokens
    );
    Ok(())
}

/// Writes a new token permit and emits its event.
#[allow(clippy::too_many_arguments)]
pub fn issue_tokens(
    permit: &mut Account<TokenPermit>,
    bump: u8,
    campaign: Pubkey,
    mint: Pubkey,
    owner: Pubkey,
    amount: u64,
    reward: u64,
    deadline: i64,
    terms_hash: [u8; 32],
    revision: u32,
) {
    let permit_key = permit.key();
    permit.set_inner(TokenPermit {
        campaign,
        mint,
        owner,
        amount,
        reward,
        deadline,
        terms_hash,
        used: false,
        revision,
        revoked: false,
        bump,
    });
    emit!(TokenPermitCreated {
        permit: permit_key,
        mint,
        owner,
        amount,
        reward,
        deadline,
        revision,
    });
}

pub fn handler(
    ctx: Context<CreateTokenPermit>,
    owner: Pubkey,
    amount: u64,
    reward: u64,
    deadline: i64,
    terms_hash: [u8; 32],
) -> Result<()> {
    let accounts = &ctx.accounts;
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
    let campaign = accounts.campaign.key();
    issue_tokens(
        &mut ctx.accounts.permit,
        ctx.bumps.permit,
        campaign,
        mint,
        owner,
        amount,
        reward,
        deadline,
        terms_hash,
        0,
    );
    Ok(())
}
