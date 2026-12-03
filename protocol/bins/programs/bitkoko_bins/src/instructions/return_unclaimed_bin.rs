//! §4.9: after the close, if every token has been burned or returned to the reserve, nobody holds
//! a claim on the Bin and redemption can never succeed. Anyone may then send the Bin to the
//! recovery recipient fixed at activation, the same rule the close applies when it finds no
//! tokens outstanding (§4.5). Nobody chooses the destination at call time.

use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, TokenAccount};
use mpl_core::instructions::TransferV1CpiBuilder;

use crate::core_asset::{read_vault_asset, require_collection_account};
use crate::error::BinsError;
use crate::events::BinReturned;
use crate::state::{Bin, BinStatus, Campaign, CampaignStatus, Config};
use crate::SEED_PREFIX;

#[derive(Accounts)]
pub struct ReturnUnclaimedBin<'info> {
    /// Anyone. Pays any rent change the transfer causes.
    #[account(mut)]
    pub caller: Signer<'info>,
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
        seeds = [SEED_PREFIX, b"campaign", bin.key().as_ref()],
        bump = campaign.bump,
        has_one = reward_mint @ BinsError::BadRewardMint,
        has_one = reserve @ BinsError::ReserveMismatch
    )]
    pub campaign: Account<'info, Campaign>,
    pub reward_mint: Account<'info, Mint>,
    /// Read only: tokens in the reserve are not outstanding (§4.6).
    pub reserve: Account<'info, TokenAccount>,
    /// CHECK: must be the Bin's asset.
    #[account(mut, address = bin.asset @ BinsError::WrongBin)]
    pub bin_asset: UncheckedAccount<'info>,
    /// CHECK: must be the Bin's recovery recipient, fixed at activation.
    #[account(address = bin.recovery @ BinsError::RecipientNotAllowed)]
    pub recovery: UncheckedAccount<'info>,
    /// CHECK: pinned to the Metaplex Core program ID.
    #[account(address = mpl_core::ID)]
    pub mpl_core_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: the Bin's collection when its asset is in one (a sealed collection, checked in the handler); omitted for a
    /// bare asset.
    pub bin_collection: Option<UncheckedAccount<'info>>,
}

pub fn handler(ctx: Context<ReturnUnclaimedBin>) -> Result<()> {
    let accounts = &ctx.accounts;
    // Still in the vault, and the campaign closed. Before the close, `close_campaign` handles a
    // zero supply itself: it burns the reserve and returns the Bin.
    require!(accounts.bin.status == BinStatus::Active, BinsError::BinNotActive);
    require!(
        accounts.campaign.status == CampaignStatus::Closed,
        BinsError::CampaignNotActive
    );
    let outstanding = accounts
        .reward_mint
        .supply
        .checked_sub(accounts.reserve.amount)
        .ok_or(BinsError::MathOverflow)?;
    require!(outstanding == 0, BinsError::TokensOutstanding);

    let asset_key = accounts.bin.asset;
    let bin_bump = [accounts.bin.bump];
    let bin_seeds: &[&[u8]] = &[SEED_PREFIX, b"bin", asset_key.as_ref(), &bin_bump];
    let asset_info = accounts.bin_asset.to_account_info();
    let collection_info = accounts.bin_collection.as_ref().map(|c| c.to_account_info());
    require_collection_account(&asset_info, collection_info.as_ref())?;
    TransferV1CpiBuilder::new(&accounts.mpl_core_program.to_account_info())
        .asset(&asset_info)
        .payer(&accounts.caller.to_account_info())
        .authority(Some(&accounts.bin.to_account_info()))
        .collection(collection_info.as_ref())
        .new_owner(&accounts.recovery.to_account_info())
        .system_program(Some(&accounts.system_program.to_account_info()))
        .invoke_signed(&[bin_seeds])?;
    let returned = read_vault_asset(&asset_info, collection_info.as_ref())?.base;
    require_keys_eq!(returned.owner, accounts.recovery.key(), BinsError::CustodyNotVerified);

    let (bin_key, recovery) = (accounts.bin.key(), accounts.recovery.key());
    ctx.accounts.bin.status = BinStatus::Returned;
    emit!(BinReturned { bin: bin_key, recovery });
    Ok(())
}
