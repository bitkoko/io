//! §4.8: intake of SPL tokens. A balance has no address of its own, so the permit is per owner and
//! mint, and the receipt's address comes from the permit.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Burn, CloseAccount, Mint, Token, TokenAccount};
use mpl_token_metadata::accounts::MasterEdition;

use crate::error::BinsError;
use crate::intake::{self, Intake};
use crate::state::{Bin, Campaign, Config, RetirementReceipt, TokenPermit};
use crate::{METHOD_SPL_BURN, SEED_PREFIX};

#[derive(Accounts)]
pub struct RetireTokensAndReward<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [SEED_PREFIX, b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"bin", bin.asset.as_ref()],
        bump = bin.bump,
        constraint = bin.key() == config.bin @ BinsError::WrongBin
    )]
    pub bin: Box<Account<'info, Bin>>,
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"campaign", bin.key().as_ref()],
        bump = campaign.bump,
        has_one = reward_mint @ BinsError::BadRewardMint,
        has_one = reserve @ BinsError::ReserveMismatch
    )]
    pub campaign: Box<Account<'info, Campaign>>,
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"token-permit", campaign.key().as_ref(), mint.key().as_ref(), owner.key().as_ref(), &permit.revision.to_le_bytes()],
        bump = permit.bump,
        has_one = owner @ BinsError::WrongAssetOwner,
        has_one = mint
    )]
    pub permit: Box<Account<'info, TokenPermit>>,
    #[account(mut)]
    pub mint: Box<Account<'info, Mint>>,
    /// Any token account of this mint that the owner owns. Closed if the burn empties it.
    #[account(
        mut,
        token::mint = mint,
        constraint = source_token.owner == owner.key() @ BinsError::WrongAssetOwner
    )]
    pub source_token: Box<Account<'info, TokenAccount>>,
    /// One receipt per token permit.
    #[account(
        init,
        payer = owner,
        space = 8 + RetirementReceipt::INIT_SPACE,
        seeds = [SEED_PREFIX, b"token-receipt", permit.key().as_ref()],
        bump
    )]
    pub receipt: Box<Account<'info, RetirementReceipt>>,
    pub reward_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = reward_mint,
        associated_token::authority = owner
    )]
    pub owner_token: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<RetireTokensAndReward>) -> Result<()> {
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

    // §4.8 profile.
    let mint = accounts.mint.key();
    require_keys_neq!(mint, accounts.reward_mint.key(), BinsError::RewardMintNotRetirable);
    require!(
        !is_metadata_edition_mint(&mint, &accounts.mint),
        BinsError::NftNotRetirableAsTokens
    );
    let amount = accounts.permit.amount;
    require!(
        accounts.source_token.amount >= amount,
        BinsError::NotEnoughToRetire
    );

    // §4.8 step 3: the owner burns exactly the permit's amount; confirm it from the mint's supply.
    let supply_before = accounts.mint.supply;
    let token_program = accounts.token_program.to_account_info();
    let owner_info = accounts.owner.to_account_info();
    token::burn(
        CpiContext::new(
            token_program.clone(),
            Burn {
                mint: accounts.mint.to_account_info(),
                from: accounts.source_token.to_account_info(),
                authority: owner_info.clone(),
            },
        ),
        amount,
    )?;
    let accounts = &mut *ctx.accounts;
    accounts.mint.reload()?;
    accounts.source_token.reload()?;
    let burned = supply_before
        .checked_sub(accounts.mint.supply)
        .ok_or(BinsError::BurnNotVerified)?;
    require!(burned == amount, BinsError::BurnNotVerified);

    // Close the emptied account so its rent goes back to the owner. Skipped when it still holds
    // tokens (for example dust someone sent after the permit) or another wallet is its close
    // authority, so neither can block the intake.
    let close_authority: Option<Pubkey> = accounts.source_token.close_authority.into();
    if accounts.source_token.amount == 0 && close_authority.is_none_or(|a| a == owner_info.key()) {
        token::close_account(CpiContext::new(
            token_program.clone(),
            CloseAccount {
                account: accounts.source_token.to_account_info(),
                destination: owner_info.clone(),
                authority: owner_info.clone(),
            },
        ))?;
    }

    // §4.4 steps 4 and 5.
    intake::pay_reward(
        &token_program,
        &accounts.reserve,
        &accounts.reward_mint,
        &accounts.owner_token,
        &accounts.campaign,
        accounts.bin.key(),
        reward,
    )?;
    let record = Intake {
        method: METHOD_SPL_BURN,
        source: mint,
        amount,
        permit: accounts.permit.key(),
        reward,
        terms_hash: accounts.permit.terms_hash,
    };
    accounts.permit.used = true;
    intake::record(
        &mut accounts.bin,
        &mut accounts.campaign,
        &mut accounts.receipt,
        ctx.bumps.receipt,
        owner_info.key(),
        &record,
        &clock,
    )
}

/// True if `mint` belongs to a Token Metadata NFT, pNFT or print: its edition PDA (master or print,
/// same address) is its mint or freeze authority. Such a mint is retired whole through §4.7. A plain
/// SPL burn would leave its metadata and edition, and its update authority could mint it again.
pub fn is_metadata_edition_mint(mint_key: &Pubkey, mint: &Mint) -> bool {
    let edition = Some(MasterEdition::find_pda(mint_key).0);
    Option::<Pubkey>::from(mint.mint_authority) == edition
        || Option::<Pubkey>::from(mint.freeze_authority) == edition
}
