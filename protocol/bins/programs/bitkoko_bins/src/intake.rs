//! What every intake method shares (§4.4 steps 1, 4 and 5): the checks that intake is open, the
//! payout from the reserve, and the receipt, history chain and accounting. Each method's
//! instruction adds only its own asset checks and burn, between `require_open` and `pay_reward`.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, TokenAccount, TransferChecked};
use solana_sha256_hasher::hashv;

use crate::error::BinsError;
use crate::events::AssetRetired;
use crate::state::{Bin, BinStatus, Campaign, CampaignStatus, Config, RetirementReceipt};
use crate::{HISTORY_DOMAIN, SEED_PREFIX};

/// One intake, as its receipt records it.
pub struct Intake {
    pub method: u8,
    pub source: Pubkey,
    pub amount: u64,
    pub permit: Pubkey,
    pub reward: u64,
    pub terms_hash: [u8; 32],
}

/// §4.4 step 1, for either kind of permit.
#[allow(clippy::too_many_arguments)]
pub fn require_open(
    config: &Config,
    bin: &Bin,
    campaign: &Campaign,
    permit_used: bool,
    permit_revoked: bool,
    permit_deadline: i64,
    reward: u64,
    now: i64,
) -> Result<()> {
    require!(!config.intake_paused, BinsError::IntakePaused);
    require!(bin.status == BinStatus::Active, BinsError::BinNotActive);
    require!(
        campaign.status == CampaignStatus::Active,
        BinsError::CampaignNotActive
    );
    require!(!permit_used, BinsError::PermitUsed);
    require!(!permit_revoked, BinsError::PermitRevoked);
    require!(now < permit_deadline, BinsError::PermitExpired);
    require!(reward <= campaign.unallocated, BinsError::BudgetExhausted);
    Ok(())
}

/// §4.4 step 4: the campaign PDA pays exactly `reward` from the reserve to `to`.
pub fn pay_reward<'info>(
    token_program: &AccountInfo<'info>,
    reserve: &Account<'info, TokenAccount>,
    reward_mint: &Account<'info, Mint>,
    to: &Account<'info, TokenAccount>,
    campaign: &Account<'info, Campaign>,
    bin_key: Pubkey,
    reward: u64,
) -> Result<()> {
    let bump = [campaign.bump];
    let seeds: &[&[u8]] = &[SEED_PREFIX, b"campaign", bin_key.as_ref(), &bump];
    token::transfer_checked(
        CpiContext::new_with_signer(
            token_program.clone(),
            TransferChecked {
                from: reserve.to_account_info(),
                mint: reward_mint.to_account_info(),
                to: to.to_account_info(),
                authority: campaign.to_account_info(),
            },
            &[seeds],
        ),
        reward,
        reward_mint.decimals,
    )
}

/// §4.4 step 5: writes the receipt, appends it to the Bin's history (§6), moves the reward from
/// U to P and emits the event. Call only after the burn is verified and the reward is paid.
pub fn record(
    bin: &mut Account<Bin>,
    campaign: &mut Account<Campaign>,
    receipt: &mut Account<RetirementReceipt>,
    receipt_bump: u8,
    owner: Pubkey,
    intake: &Intake,
    clock: &Clock,
) -> Result<()> {
    let sequence = bin
        .receipt_count
        .checked_add(1)
        .ok_or(BinsError::MathOverflow)?;
    let prior_head = bin.history_head;
    let receipt_key = receipt.key();
    let bin_key = bin.key();

    receipt.set_inner(RetirementReceipt {
        bin: bin_key,
        campaign: campaign.key(),
        permit: intake.permit,
        source_asset: intake.source,
        owner,
        recipient: owner,
        reward: intake.reward,
        method: intake.method,
        amount: intake.amount,
        slot: clock.slot,
        timestamp: clock.unix_timestamp,
        terms_hash: intake.terms_hash,
        sequence,
        prior_head,
        bump: receipt_bump,
    });

    let mut receipt_data = Vec::with_capacity(RetirementReceipt::INIT_SPACE);
    AnchorSerialize::serialize(&**receipt, &mut receipt_data)?;
    let receipt_hash = hashv(&[&receipt_data]);
    let head = hashv(&[
        HISTORY_DOMAIN,
        &prior_head,
        receipt_key.as_ref(),
        receipt_hash.as_ref(),
    ])
    .to_bytes();

    campaign.unallocated = campaign
        .unallocated
        .checked_sub(intake.reward)
        .ok_or(BinsError::MathOverflow)?;
    campaign.paid = campaign
        .paid
        .checked_add(intake.reward)
        .ok_or(BinsError::MathOverflow)?;
    bin.receipt_count = sequence;
    bin.history_head = head;

    emit!(AssetRetired {
        bin: bin_key,
        receipt: receipt_key,
        source_asset: intake.source,
        owner,
        method: intake.method,
        amount: intake.amount,
        reward: intake.reward,
        sequence,
        history_head: head,
    });
    Ok(())
}
