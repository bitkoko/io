//! Bitkoko Bins Protocol, v0 Solana pilot.
//!
//! The specification is `docs/BITKOKO-BINS-PROTOCOL.md`; section numbers in comments refer to it.
//! An owner retires an allowlisted unwanted asset (a Metaplex Core asset, a Token Metadata NFT or
//! pNFT, or SPL tokens) and receives redemption tokens in the same transaction. Enough tokens
//! redeem the vaulted artwork, the Bin.

use anchor_lang::prelude::*;

pub mod core_asset;
pub mod error;
pub mod events;
pub mod instructions;
pub mod intake;
pub mod recipients;
pub mod state;

pub use instructions::*;
pub use state::*;

declare_id!("FE3CNRov5qb3CjRWmAASJgRbaxdVUhd6a2XY8ZK2hoVN");

/// Every PDA seed list starts with this prefix (§2).
pub const SEED_PREFIX: &[u8] = b"bins-v1";
/// Domain separator for the Bin's history hash chain (§6).
pub const HISTORY_DOMAIN: &[u8] = b"bitkoko-bins-v1";
/// Receipt methods (§4.4, §4.7, §4.8).
pub const METHOD_CORE_BURN: u8 = 1;
pub const METHOD_TOKEN_METADATA_BURN: u8 = 2;
pub const METHOD_SPL_BURN: u8 = 3;
/// The latest `close_after` activation accepts, from now (§3): a year.
pub const MAX_CLOSE_AFTER: i64 = 365 * 86_400;

#[program]
pub mod bitkoko_bins {
    use super::*;

    /// §4.2. Once per deployment, signed by the program's upgrade authority, which names the admin.
    pub fn init_config(ctx: Context<InitConfig>, admin: Pubkey) -> Result<()> {
        instructions::init_config::handler(ctx, admin)
    }

    /// §4.2. Stops permits and intake. Never stops redemption.
    pub fn set_pause(ctx: Context<SetPause>, paused: bool) -> Result<()> {
        instructions::set_pause::handler(ctx, paused)
    }

    /// §3. Vaults the Bin and opens its campaign, in one transaction. `recovery` receives the Bin
    /// if no token is ever outstanding again (§4.5, §4.9).
    pub fn activate_bin(
        ctx: Context<ActivateBin>,
        cost: u64,
        terms_hash: [u8; 32],
        close_after: i64,
        recovery: Pubkey,
    ) -> Result<()> {
        instructions::activate_bin::handler(ctx, cost, terms_hash, close_after, recovery)
    }

    /// §4.3. Allowlists one source asset for one owner at a fixed reward.
    pub fn create_permit(
        ctx: Context<CreatePermit>,
        owner: Pubkey,
        reward: u64,
        deadline: i64,
        terms_hash: [u8; 32],
    ) -> Result<()> {
        instructions::create_permit::handler(ctx, owner, reward, deadline, terms_hash)
    }

    /// §4.3. Revokes an unused permit and issues its next revision with new terms.
    pub fn replace_permit(
        ctx: Context<ReplacePermit>,
        owner: Pubkey,
        reward: u64,
        deadline: i64,
        terms_hash: [u8; 32],
    ) -> Result<()> {
        instructions::replace_permit::handler(ctx, owner, reward, deadline, terms_hash)
    }

    /// §4.3. Revokes an unused permit.
    pub fn revoke_permit(ctx: Context<RevokePermit>) -> Result<()> {
        instructions::revoke_permit::handler(ctx)
    }

    /// §4.4. Burns the source asset, pays the reward and writes the receipt atomically.
    pub fn retire_and_reward(ctx: Context<RetireAndReward>) -> Result<()> {
        instructions::retire_and_reward::handler(ctx)
    }

    /// §4.7. Burns a Token Metadata NFT or pNFT, pays the reward and writes the receipt atomically.
    pub fn retire_metadata_nft_and_reward(ctx: Context<RetireMetadataNftAndReward>) -> Result<()> {
        instructions::retire_metadata_nft::handler(ctx)
    }

    /// §4.8. Allowlists one owner to retire an exact amount of one SPL token at a fixed reward.
    pub fn create_token_permit(
        ctx: Context<CreateTokenPermit>,
        owner: Pubkey,
        amount: u64,
        reward: u64,
        deadline: i64,
        terms_hash: [u8; 32],
    ) -> Result<()> {
        instructions::create_token_permit::handler(ctx, owner, amount, reward, deadline, terms_hash)
    }

    /// §4.8. Revokes an unused token permit and issues its next revision with new terms.
    pub fn replace_token_permit(
        ctx: Context<ReplaceTokenPermit>,
        amount: u64,
        reward: u64,
        deadline: i64,
        terms_hash: [u8; 32],
    ) -> Result<()> {
        instructions::replace_token_permit::handler(ctx, amount, reward, deadline, terms_hash)
    }

    /// §4.8. Revokes an unused token permit.
    pub fn revoke_token_permit(ctx: Context<RevokeTokenPermit>) -> Result<()> {
        instructions::revoke_token_permit::handler(ctx)
    }

    /// §4.8. Burns the permitted SPL tokens, pays the reward and writes the receipt atomically.
    pub fn retire_tokens_and_reward(ctx: Context<RetireTokensAndReward>) -> Result<()> {
        instructions::retire_tokens::handler(ctx)
    }

    /// §4.5. Burns the reserve and fixes the Bin's cost at the supply left (D1); with none left,
    /// sends the Bin to its recovery recipient.
    pub fn close_campaign(ctx: Context<CloseCampaign>) -> Result<()> {
        instructions::close_campaign::handler(ctx)
    }

    /// §4.6. Burns every outstanding token, at most `max_tokens_to_burn`, and delivers the Bin
    /// atomically.
    pub fn redeem_bin(ctx: Context<RedeemBin>, max_tokens_to_burn: u64) -> Result<()> {
        instructions::redeem_bin::handler(ctx, max_tokens_to_burn)
    }

    /// §4.9. After the close, with no token outstanding, sends the Bin to its recovery recipient.
    pub fn return_unclaimed_bin(ctx: Context<ReturnUnclaimedBin>) -> Result<()> {
        instructions::return_unclaimed_bin::handler(ctx)
    }
}
