use anchor_lang::prelude::*;
use anchor_spl::token::Mint;

use crate::error::BinsError;
use crate::events::ConfigInitialized;
use crate::program::BitkokoBins;
use crate::state::Config;
use crate::SEED_PREFIX;

/// Once per deployment, signed by the program's upgrade authority, which names the admin (§2,
/// trust). On mainnet that authority is the upgrade multisig's vault, signing through a Squads
/// vault transaction, and the admin is the second multisig (D8). An immutable program can no
/// longer be initialized, so initialize before removing the upgrade authority.
#[derive(Accounts)]
pub struct InitConfig<'info> {
    /// The upgrade authority recorded in `program_data`. Pays for the config.
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        init,
        payer = authority,
        space = 8 + Config::INIT_SPACE,
        seeds = [SEED_PREFIX, b"config"],
        bump
    )]
    pub config: Account<'info, Config>,
    pub reward_mint: Account<'info, Mint>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ BinsError::NotUpgradeAuthority)]
    pub program: Program<'info, BitkokoBins>,
    #[account(constraint = program_data.upgrade_authority_address == Some(authority.key()) @ BinsError::NotUpgradeAuthority)]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<InitConfig>, admin: Pubkey) -> Result<()> {
    require_keys_neq!(admin, Pubkey::default(), BinsError::NotAdmin);
    // D8: the admin and the upgrade authority are different keys. That alone does not make them
    // independent signers; the deployment check compares the two multisigs' members.
    require_keys_neq!(admin, ctx.accounts.authority.key(), BinsError::AdminIsUpgradeAuthority);
    // What activation will require of the reward mint and can already be known now (§3 step 4).
    // Its supply and mint authority are checked at activation, after the supply is minted.
    let mint = &ctx.accounts.reward_mint;
    require!(mint.decimals == 0, BinsError::BadRewardMint);
    require!(mint.freeze_authority.is_none(), BinsError::BadRewardMint);
    let config = &mut ctx.accounts.config;
    config.admin = admin;
    config.reward_mint = ctx.accounts.reward_mint.key();
    config.bin = Pubkey::default();
    config.intake_paused = false;
    config.bump = ctx.bumps.config;
    emit!(ConfigInitialized {
        admin,
        reward_mint: config.reward_mint,
        upgrade_authority: ctx.accounts.authority.key(),
    });
    Ok(())
}
