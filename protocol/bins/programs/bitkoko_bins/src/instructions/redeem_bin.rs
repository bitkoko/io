use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, Token, TokenAccount};
use mpl_core::instructions::TransferV1CpiBuilder;

use crate::core_asset::{read_vault_asset, require_collection_account};
use crate::error::BinsError;
use crate::events::BinRedeemed;
use crate::recipients::require_deliverable;
use crate::state::{Bin, BinStatus, Campaign, CampaignStatus, Config, RedemptionReceipt};
use crate::SEED_PREFIX;

#[derive(Accounts)]
pub struct RedeemBin<'info> {
    #[account(mut)]
    pub redeemer: Signer<'info>,
    /// CHECK: any address the redeemer chooses, except this deployment's own (checked in the handler).
    pub recipient: UncheckedAccount<'info>,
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
    /// Read only: tokens in the reserve are not outstanding. Nobody can move them out (§4.6).
    pub reserve: Account<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = reward_mint,
        token::authority = redeemer
    )]
    pub redeemer_token: Account<'info, TokenAccount>,
    /// CHECK: must be the Bin's asset.
    #[account(mut, address = bin.asset @ BinsError::WrongBin)]
    pub bin_asset: UncheckedAccount<'info>,
    /// Its address is unique per Bin, so a second redemption cannot create it.
    #[account(
        init,
        payer = redeemer,
        space = 8 + RedemptionReceipt::INIT_SPACE,
        seeds = [SEED_PREFIX, b"redemption", bin.key().as_ref()],
        bump
    )]
    pub redemption: Account<'info, RedemptionReceipt>,
    /// CHECK: pinned to the Metaplex Core program ID.
    #[account(address = mpl_core::ID)]
    pub mpl_core_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    /// CHECK: the Bin's collection when its asset is in one (a sealed collection, checked in the handler); omitted for a
    /// bare asset.
    pub bin_collection: Option<UncheckedAccount<'info>>,
}

/// `max_tokens_to_burn` is the most the redeemer agreed to burn, normally the "tokens required
/// now" they were shown (§4.6). Once redemption is open that amount can only fall.
pub fn handler(ctx: Context<RedeemBin>, max_tokens_to_burn: u64) -> Result<()> {
    let clock = Clock::get()?;
    let accounts = &ctx.accounts;

    // §4.6. Deliberately no pause check: a pause never blocks redemption.
    require!(accounts.bin.status == BinStatus::Active, BinsError::BinNotActive);
    require!(
        accounts.campaign.status == CampaignStatus::Closed || accounts.campaign.unallocated == 0,
        BinsError::RedemptionNotOpen
    );
    // §4.6 (D2 Part 1): burn every token outstanding, the supply less the reserve's balance.
    // Tokens holders burned or sent to the reserve no longer block redemption. It never exceeds
    // the cost fixed at the close: nothing can mint, and the reserve only grows after the close.
    let outstanding = accounts
        .reward_mint
        .supply
        .checked_sub(accounts.reserve.amount)
        .ok_or(BinsError::MathOverflow)?;
    // With nothing outstanding nobody holds a claim: no redemption that burns nothing.
    require!(outstanding > 0, BinsError::NothingOutstanding);
    // A prepared redemption never burns more than its signer approved.
    require!(outstanding <= max_tokens_to_burn, BinsError::BurnAboveMaximum);
    require!(
        accounts.redeemer_token.amount >= outstanding,
        BinsError::InsufficientTokens
    );
    // §4.6: never deliver the Bin to an address of this deployment or to a program the
    // instruction calls. Nothing could ever move it out again.
    require_deliverable(
        &accounts.recipient.key(),
        &accounts.config.key(),
        &accounts.bin.key(),
        &accounts.campaign.key(),
        &accounts.bin.asset,
        &accounts.reward_mint.key(),
    )?;

    // The Bin's collection, when it is in one (the migrated-artwork profile), before anything burns.
    let collection_info = accounts.bin_collection.as_ref().map(|c| c.to_account_info());
    require_collection_account(&accounts.bin_asset.to_account_info(), collection_info.as_ref())?;

    token::burn(
        CpiContext::new(
            accounts.token_program.to_account_info(),
            Burn {
                mint: accounts.reward_mint.to_account_info(),
                from: accounts.redeemer_token.to_account_info(),
                authority: accounts.redeemer.to_account_info(),
            },
        ),
        outstanding,
    )?;

    let asset_key = accounts.bin.asset;
    let bin_bump = [accounts.bin.bump];
    let bin_seeds: &[&[u8]] = &[SEED_PREFIX, b"bin", asset_key.as_ref(), &bin_bump];
    let asset_info = accounts.bin_asset.to_account_info();
    TransferV1CpiBuilder::new(&accounts.mpl_core_program.to_account_info())
        .asset(&asset_info)
        .payer(&accounts.redeemer.to_account_info())
        .authority(Some(&accounts.bin.to_account_info()))
        .collection(collection_info.as_ref())
        .new_owner(&accounts.recipient.to_account_info())
        .system_program(Some(&accounts.system_program.to_account_info()))
        .invoke_signed(&[bin_seeds])?;
    let delivered = read_vault_asset(&asset_info, collection_info.as_ref())?.base;
    require_keys_eq!(
        delivered.owner,
        accounts.recipient.key(),
        BinsError::CustodyNotVerified
    );

    let bin_key = accounts.bin.key();
    let redeemer_key = accounts.redeemer.key();
    let recipient_key = accounts.recipient.key();

    let redemption = &mut ctx.accounts.redemption;
    redemption.bin = bin_key;
    redemption.redeemer = redeemer_key;
    redemption.recipient = recipient_key;
    redemption.amount = outstanding;
    redemption.slot = clock.slot;
    redemption.timestamp = clock.unix_timestamp;
    redemption.bump = ctx.bumps.redemption;

    ctx.accounts.bin.status = BinStatus::Redeemed;
    let campaign = &mut ctx.accounts.campaign;
    if campaign.status == CampaignStatus::Active {
        campaign.status = CampaignStatus::Closed;
    }

    emit!(BinRedeemed {
        bin: bin_key,
        redeemer: redeemer_key,
        recipient: recipient_key,
        amount: outstanding,
    });
    Ok(())
}
