use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, TokenAccount};
use mpl_core::instructions::{TransferV1CpiBuilder, UpdateV1CpiBuilder};
use mpl_core::types::UpdateAuthority;

use crate::core_asset::read_vault_asset;
use crate::error::BinsError;
use crate::events::BinActivated;
use crate::recipients::require_deliverable;
use crate::state::{Bin, BinStatus, Campaign, CampaignStatus, Config};
use crate::{MAX_CLOSE_AFTER, SEED_PREFIX};

#[derive(Accounts)]
pub struct ActivateBin<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"config"],
        bump = config.bump,
        has_one = admin @ BinsError::NotAdmin,
        has_one = reward_mint @ BinsError::BadRewardMint
    )]
    pub config: Account<'info, Config>,
    /// CHECK: checked as a supported Core asset owned by `admin` in the handler (§4.1).
    #[account(mut)]
    pub asset: UncheckedAccount<'info>,
    #[account(
        init,
        payer = admin,
        space = 8 + Bin::INIT_SPACE,
        seeds = [SEED_PREFIX, b"bin", asset.key().as_ref()],
        bump
    )]
    pub bin: Account<'info, Bin>,
    #[account(
        init,
        payer = admin,
        space = 8 + Campaign::INIT_SPACE,
        seeds = [SEED_PREFIX, b"campaign", bin.key().as_ref()],
        bump
    )]
    pub campaign: Account<'info, Campaign>,
    pub reward_mint: Account<'info, Mint>,
    #[account(
        associated_token::mint = reward_mint,
        associated_token::authority = campaign
    )]
    pub reserve: Account<'info, TokenAccount>,
    /// CHECK: pinned to the Metaplex Core program ID.
    #[account(address = mpl_core::ID)]
    pub mpl_core_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: the Bin's collection when its asset is in one (a sealed collection, checked in the handler); omitted for a
    /// bare asset.
    pub bin_collection: Option<UncheckedAccount<'info>>,
}

pub fn handler(
    ctx: Context<ActivateBin>,
    cost: u64,
    terms_hash: [u8; 32],
    close_after: i64,
    recovery: Pubkey,
) -> Result<()> {
    let accounts = &ctx.accounts;
    require_keys_eq!(
        accounts.config.bin,
        Pubkey::default(),
        BinsError::BinAlreadyActivated
    );
    require!(cost > 0, BinsError::ZeroCost);
    // §3: anyone may close once close_after has passed, so it must lie ahead, and not so far that
    // a lost admin key locks the Bin for good (D1). Also catches milliseconds passed as seconds.
    let now = Clock::get()?.unix_timestamp;
    require!(
        close_after > now && close_after <= now.saturating_add(MAX_CLOSE_AFTER),
        BinsError::CloseAfterOutOfRange
    );

    // §3, §4.9: the disclosed recovery recipient, fixed here for good. The Bin goes there only if
    // no token is outstanding, so it must be an address that can move it on.
    require_deliverable(
        &recovery,
        &accounts.config.key(),
        &accounts.bin.key(),
        &accounts.campaign.key(),
        &accounts.asset.key(),
        &accounts.reward_mint.key(),
    )?;

    let asset_info = accounts.asset.to_account_info();
    let collection_info = accounts.bin_collection.as_ref().map(|c| c.to_account_info());
    let vault = read_vault_asset(&asset_info, collection_info.as_ref())?;
    let asset = vault.base;
    require_keys_eq!(asset.owner, accounts.admin.key(), BinsError::WrongAssetOwner);
    // §3, D7: whoever holds the update authority could rewrite the vaulted artwork or add a
    // plugin that makes it unredeemable. It must be the admin's, to be removed below, or none.
    // A member of a collection keeps it: `read_vault_asset` required that collection to be
    // sealed, so nobody holds it (the migrated-artwork profile).
    let remove_update_authority = match asset.update_authority {
        UpdateAuthority::None => false,
        UpdateAuthority::Address(authority) if authority == accounts.admin.key() => true,
        UpdateAuthority::Collection(_) => false,
        _ => return err!(BinsError::BinUpdateAuthority),
    };

    // §3 step 4: a fixed supply of exactly C, all of it in the reserve, and nobody able to mint more.
    let mint = &accounts.reward_mint;
    require!(mint.decimals == 0, BinsError::BadRewardMint);
    require!(mint.mint_authority.is_none(), BinsError::BadRewardMint);
    require!(mint.freeze_authority.is_none(), BinsError::BadRewardMint);
    require!(mint.supply == cost, BinsError::BadRewardMint);
    require!(accounts.reserve.amount == cost, BinsError::ReserveMismatch);

    // §3 step 3: move the Bin into the Bin PDA, then confirm custody from the account itself.
    TransferV1CpiBuilder::new(&accounts.mpl_core_program.to_account_info())
        .asset(&asset_info)
        .payer(&accounts.admin.to_account_info())
        .authority(Some(&accounts.admin.to_account_info()))
        .collection(collection_info.as_ref())
        .new_owner(&accounts.bin.to_account_info())
        .system_program(Some(&accounts.system_program.to_account_info()))
        .invoke()?;
    if remove_update_authority {
        UpdateV1CpiBuilder::new(&accounts.mpl_core_program.to_account_info())
            .asset(&asset_info)
            .payer(&accounts.admin.to_account_info())
            .authority(Some(&accounts.admin.to_account_info()))
            .system_program(&accounts.system_program.to_account_info())
            .new_update_authority(UpdateAuthority::None)
            .invoke()?;
    }
    let vaulted = read_vault_asset(&asset_info, collection_info.as_ref())?;
    require_keys_eq!(vaulted.base.owner, accounts.bin.key(), BinsError::CustodyNotVerified);
    let expected = match vault.collection {
        Some(collection) => UpdateAuthority::Collection(collection),
        None => UpdateAuthority::None,
    };
    require!(
        vaulted.base.update_authority == expected,
        BinsError::BinUpdateAuthority
    );

    let bin_key = accounts.bin.key();
    let campaign_key = accounts.campaign.key();
    let asset_key = accounts.asset.key();
    let reward_mint = accounts.reward_mint.key();
    let reserve = accounts.reserve.key();

    let bin = &mut ctx.accounts.bin;
    bin.asset = asset_key;
    bin.campaign = campaign_key;
    bin.recovery = recovery;
    bin.cost = cost;
    bin.terms_hash = terms_hash;
    bin.status = BinStatus::Active;
    bin.receipt_count = 0;
    bin.history_head = [0; 32];
    bin.bump = ctx.bumps.bin;

    let campaign = &mut ctx.accounts.campaign;
    campaign.bin = bin_key;
    campaign.reward_mint = reward_mint;
    campaign.reserve = reserve;
    campaign.budget = cost;
    campaign.unallocated = cost;
    campaign.paid = 0;
    campaign.burned_at_close = 0;
    campaign.close_after = close_after;
    campaign.status = CampaignStatus::Active;
    campaign.bump = ctx.bumps.campaign;

    ctx.accounts.config.bin = bin_key;

    emit!(BinActivated {
        bin: bin_key,
        asset: asset_key,
        campaign: campaign_key,
        cost,
        recovery,
    });
    Ok(())
}
