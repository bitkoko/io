use anchor_lang::prelude::*;

use crate::error::BinsError;
use crate::events::PermitCreated;
use crate::state::{Bin, BinStatus, Campaign, CampaignStatus, Config, Permit};
use crate::SEED_PREFIX;

/// The revision `create_permit` and `create_token_permit` issue, as it appears in the seeds.
pub const FIRST_REVISION: [u8; 4] = 0u32.to_le_bytes();

#[derive(Accounts)]
pub struct CreatePermit<'info> {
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
    /// CHECK: only its address is recorded here; its profile and owner are checked at intake.
    pub source_asset: UncheckedAccount<'info>,
    /// Revision 0. It exists once per source and campaign: later terms go in `replace_permit`.
    #[account(
        init,
        payer = admin,
        space = 8 + Permit::INIT_SPACE,
        seeds = [SEED_PREFIX, b"permit", campaign.key().as_ref(), source_asset.key().as_ref(), &FIRST_REVISION],
        bump
    )]
    pub permit: Account<'info, Permit>,
    pub system_program: Program<'info, System>,
}

/// What every permit issue requires (§4.3, §4.8): intake open, an active Bin and campaign, a
/// reward above zero and a deadline ahead.
pub fn require_can_issue(config: &Config, bin: &Bin, campaign: &Campaign, reward: u64, deadline: i64) -> Result<()> {
    require!(!config.intake_paused, BinsError::IntakePaused);
    require!(bin.status == BinStatus::Active, BinsError::BinNotActive);
    require!(campaign.status == CampaignStatus::Active, BinsError::CampaignNotActive);
    require!(reward > 0, BinsError::ZeroReward);
    require!(deadline > Clock::get()?.unix_timestamp, BinsError::DeadlineInPast);
    Ok(())
}

/// Writes a new permit and emits its event. Shared by `create_permit` and `replace_permit`.
#[allow(clippy::too_many_arguments)]
pub fn issue(
    permit: &mut Account<Permit>,
    bump: u8,
    campaign: Pubkey,
    source_asset: Pubkey,
    owner: Pubkey,
    reward: u64,
    deadline: i64,
    terms_hash: [u8; 32],
    revision: u32,
) {
    let permit_key = permit.key();
    permit.set_inner(Permit {
        campaign,
        source_asset,
        owner,
        reward,
        deadline,
        terms_hash,
        used: false,
        revision,
        revoked: false,
        bump,
    });
    emit!(PermitCreated {
        permit: permit_key,
        source_asset,
        owner,
        reward,
        deadline,
        revision,
    });
}

pub fn handler(
    ctx: Context<CreatePermit>,
    owner: Pubkey,
    reward: u64,
    deadline: i64,
    terms_hash: [u8; 32],
) -> Result<()> {
    let accounts = &ctx.accounts;
    require_can_issue(&accounts.config, &accounts.bin, &accounts.campaign, reward, deadline)?;
    require_keys_neq!(
        accounts.source_asset.key(),
        accounts.bin.asset,
        BinsError::CannotRetireBin
    );
    let (campaign, source_asset) = (accounts.campaign.key(), accounts.source_asset.key());
    issue(
        &mut ctx.accounts.permit,
        ctx.bumps.permit,
        campaign,
        source_asset,
        owner,
        reward,
        deadline,
        terms_hash,
        0,
    );
    Ok(())
}
