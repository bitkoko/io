use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, Token, TokenAccount};
use mpl_core::instructions::TransferV1CpiBuilder;

use crate::core_asset::{read_vault_asset, require_collection_account};
use crate::error::BinsError;
use crate::events::{BinReturned, CampaignClosed};
use crate::state::{Bin, BinStatus, Campaign, CampaignStatus, Config};
use crate::SEED_PREFIX;

#[derive(Accounts)]
pub struct CloseCampaign<'info> {
    /// The admin at any time; anyone once `close_after` has passed. Pays rent changes on a return.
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
        mut,
        seeds = [SEED_PREFIX, b"campaign", bin.key().as_ref()],
        bump = campaign.bump,
        has_one = reward_mint @ BinsError::BadRewardMint,
        has_one = reserve @ BinsError::ReserveMismatch
    )]
    pub campaign: Account<'info, Campaign>,
    #[account(mut)]
    pub reward_mint: Account<'info, Mint>,
    #[account(mut)]
    pub reserve: Account<'info, TokenAccount>,
    /// CHECK: must be the Bin's asset; only moved when no tokens are left outside the reserve.
    #[account(mut, address = bin.asset @ BinsError::WrongBin)]
    pub bin_asset: UncheckedAccount<'info>,
    /// CHECK: must be the Bin's recovery recipient; receives the Bin only when no tokens are left.
    #[account(address = bin.recovery @ BinsError::RecipientNotAllowed)]
    pub recovery: UncheckedAccount<'info>,
    /// CHECK: pinned to the Metaplex Core program ID.
    #[account(address = mpl_core::ID)]
    pub mpl_core_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    /// CHECK: the Bin's collection when its asset is in one (a sealed collection, checked in the handler); omitted for a
    /// bare asset.
    pub bin_collection: Option<UncheckedAccount<'info>>,
}

pub fn handler(ctx: Context<CloseCampaign>) -> Result<()> {
    {
        let accounts = &ctx.accounts;
        require!(accounts.bin.status == BinStatus::Active, BinsError::BinNotActive);
        require!(
            accounts.campaign.status == CampaignStatus::Active,
            BinsError::CampaignNotActive
        );
        if accounts.caller.key() != accounts.config.admin {
            require!(
                Clock::get()?.unix_timestamp >= accounts.campaign.close_after,
                BinsError::CloseNotYetAllowed
            );
        }
    }

    // Burn the whole reserve: the unpaid U plus anything sent to it directly. Afterwards the
    // supply is exactly what holders hold, so a Bin priced at that supply stays redeemable (D1).
    let bin_key = ctx.accounts.bin.key();
    let campaign_bump = [ctx.accounts.campaign.bump];
    let campaign_seeds: &[&[u8]] = &[SEED_PREFIX, b"campaign", bin_key.as_ref(), &campaign_bump];
    let burned = ctx.accounts.reserve.amount;
    if burned > 0 {
        token::burn(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Burn {
                    mint: ctx.accounts.reward_mint.to_account_info(),
                    from: ctx.accounts.reserve.to_account_info(),
                    authority: ctx.accounts.campaign.to_account_info(),
                },
                &[campaign_seeds],
            ),
            burned,
        )?;
    }
    ctx.accounts.reward_mint.reload()?;
    let remaining = ctx.accounts.reward_mint.supply;

    let returned_to_recovery = remaining == 0;
    if returned_to_recovery {
        // Nobody holds a token, so nobody holds a claim: the Bin goes to its recovery recipient
        // (§4.5).
        let accounts = &ctx.accounts;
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
        emit!(BinReturned {
            bin: accounts.bin.key(),
            recovery: accounts.recovery.key(),
        });
    }

    let paid = ctx.accounts.campaign.paid;
    let campaign = &mut ctx.accounts.campaign;
    campaign.burned_at_close = burned;
    campaign.unallocated = 0;
    campaign.status = CampaignStatus::Closed;

    let bin = &mut ctx.accounts.bin;
    if returned_to_recovery {
        bin.status = BinStatus::Returned;
    } else {
        bin.cost = remaining;
    }

    emit!(CampaignClosed {
        bin: bin_key,
        paid,
        burned_at_close: burned,
        cost: remaining,
        returned_to_recovery,
    });
    Ok(())
}
