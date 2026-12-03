use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};
use mpl_core::instructions::BurnV1CpiBuilder;

use crate::core_asset::{is_burned, read_supported_asset};
use crate::error::BinsError;
use crate::intake::{self, Intake};
use crate::state::{Bin, Campaign, Config, Permit, RetirementReceipt};
use crate::{METHOD_CORE_BURN, SEED_PREFIX};

#[derive(Accounts)]
pub struct RetireAndReward<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [SEED_PREFIX, b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"bin", bin.asset.as_ref()],
        bump = bin.bump,
        constraint = bin.key() == config.bin @ BinsError::WrongBin
    )]
    pub bin: Account<'info, Bin>,
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"campaign", bin.key().as_ref()],
        bump = campaign.bump,
        has_one = reward_mint @ BinsError::BadRewardMint,
        has_one = reserve @ BinsError::ReserveMismatch
    )]
    pub campaign: Account<'info, Campaign>,
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"permit", campaign.key().as_ref(), source_asset.key().as_ref(), &permit.revision.to_le_bytes()],
        bump = permit.bump,
        has_one = owner @ BinsError::WrongAssetOwner
    )]
    pub permit: Account<'info, Permit>,
    /// CHECK: checked as a supported Core asset owned by `owner` in the handler (§4.1).
    #[account(mut)]
    pub source_asset: UncheckedAccount<'info>,
    /// Its address is unique per source asset, so a second intake of the same asset cannot create it.
    #[account(
        init,
        payer = owner,
        space = 8 + RetirementReceipt::INIT_SPACE,
        seeds = [SEED_PREFIX, b"receipt", source_asset.key().as_ref()],
        bump
    )]
    pub receipt: Account<'info, RetirementReceipt>,
    pub reward_mint: Account<'info, Mint>,
    #[account(mut)]
    pub reserve: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = reward_mint,
        associated_token::authority = owner
    )]
    pub owner_token: Account<'info, TokenAccount>,
    /// CHECK: pinned to the Metaplex Core program ID.
    #[account(address = mpl_core::ID)]
    pub mpl_core_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<RetireAndReward>) -> Result<()> {
    let clock = Clock::get()?;
    let accounts = &ctx.accounts;

    // §4.4 step 1.
    let reward = accounts.permit.reward;
    intake::require_open(
        &accounts.config,
        &accounts.bin,
        &accounts.campaign,
        accounts.permit.used,
        accounts.permit.revoked,
        accounts.permit.deadline,
        reward,
        clock.unix_timestamp,
    )?;

    // §4.4 step 2.
    require_keys_neq!(
        accounts.source_asset.key(),
        accounts.bin.asset,
        BinsError::CannotRetireBin
    );
    let source_info = accounts.source_asset.to_account_info();
    let source = read_supported_asset(&source_info)?;
    require_keys_eq!(source.owner, accounts.owner.key(), BinsError::WrongAssetOwner);

    // §4.4 step 3: the owner burns through Core; then confirm the burned state from the account.
    BurnV1CpiBuilder::new(&accounts.mpl_core_program.to_account_info())
        .asset(&source_info)
        .payer(&accounts.owner.to_account_info())
        .authority(Some(&accounts.owner.to_account_info()))
        .system_program(Some(&accounts.system_program.to_account_info()))
        .invoke()?;
    require!(is_burned(&source_info)?, BinsError::BurnNotVerified);

    // §4.4 step 4: pay exactly the permit's reward from the reserve.
    intake::pay_reward(
        &accounts.token_program.to_account_info(),
        &accounts.reserve,
        &accounts.reward_mint,
        &accounts.owner_token,
        &accounts.campaign,
        accounts.bin.key(),
        reward,
    )?;

    // §4.4 step 5: receipt, history chain (§6), accounting.
    let record = Intake {
        method: METHOD_CORE_BURN,
        source: accounts.source_asset.key(),
        amount: 1,
        permit: accounts.permit.key(),
        reward,
        terms_hash: accounts.permit.terms_hash,
    };
    let owner = accounts.owner.key();
    let accounts = &mut *ctx.accounts;
    accounts.permit.used = true;
    intake::record(
        &mut accounts.bin,
        &mut accounts.campaign,
        &mut accounts.receipt,
        ctx.bumps.receipt,
        owner,
        &record,
        &clock,
    )
}
