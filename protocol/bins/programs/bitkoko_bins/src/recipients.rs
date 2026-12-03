//! Where the Bin may go (§4.6, §4.9): never to an address of this deployment or to a program the
//! instructions call, where nothing could ever move it out again.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::get_associated_token_address;
use mpl_core::accounts::AssetSigner;

use crate::error::BinsError;
use crate::SEED_PREFIX;

/// Refuses `recipient` if it is one of this deployment's own addresses for the Bin over `asset`,
/// one of the programs the protocol calls, or the default key (the system program's ID).
pub fn require_deliverable(recipient: &Pubkey, config: &Pubkey, bin: &Pubkey, campaign: &Pubkey, asset: &Pubkey, reward_mint: &Pubkey) -> Result<()> {
    let redemption = Pubkey::find_program_address(&[SEED_PREFIX, b"redemption", bin.as_ref()], &crate::ID).0;
    let not_allowed = [
        *bin,
        *campaign,
        *config,
        redemption,
        get_associated_token_address(campaign, reward_mint),
        *asset,
        AssetSigner::find_pda(asset).0,
        crate::ID,
        mpl_core::ID,
        anchor_spl::token::ID,
        anchor_lang::system_program::ID,
    ];
    require!(!not_allowed.contains(recipient), BinsError::RecipientNotAllowed);
    Ok(())
}
