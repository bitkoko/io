use anchor_lang::prelude::*;

use crate::error::GatewayError;
use crate::events::ConfigInitialized;
use crate::program::BitkokoGateway;
use crate::state::Config;
use crate::{validate_attesters, MAINNET_GENESIS, MIN_MAINNET_CLAIM_WINDOW, SEED_PREFIX};

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct InitConfigArgs {
    pub admin: Pubkey,
    pub genesis_hash: [u8; 32],
    pub attesters: Vec<[u8; 32]>,
    pub threshold: u8,
    pub release_delay: i64,
    /// Seconds claims stay open after a route closes (§8). At least seven days on mainnet.
    pub claim_window: i64,
}

/// Once per deployment, signed by the program's upgrade authority (the Bins pattern, spec D8), which names the
/// admin. The genesis hash is given here because a program cannot read it; the app compares it with the RPC's.
#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ GatewayError::NotUpgradeAuthority)]
    pub program: Program<'info, BitkokoGateway>,
    #[account(constraint = program_data.upgrade_authority_address == Some(authority.key()) @ GatewayError::NotUpgradeAuthority)]
    pub program_data: Account<'info, ProgramData>,
    #[account(init, payer = authority, space = 8 + Config::INIT_SPACE, seeds = [SEED_PREFIX, b"config"], bump)]
    pub config: Account<'info, Config>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<InitConfig>, args: InitConfigArgs) -> Result<()> {
    require_keys_neq!(args.admin, Pubkey::default(), GatewayError::NotAdmin);
    require_keys_neq!(args.admin, ctx.accounts.authority.key(), GatewayError::AdminIsUpgradeAuthority);
    validate_attesters(&args.attesters, args.threshold, &args.genesis_hash)?;
    require!(args.release_delay >= 0, GatewayError::BadReleaseDelay);
    require!(args.claim_window >= 0, GatewayError::ClaimWindowTooShort);
    if args.genesis_hash == MAINNET_GENESIS.to_bytes() {
        require!(args.claim_window >= MIN_MAINNET_CLAIM_WINDOW, GatewayError::ClaimWindowTooShort);
    }
    let config = &mut ctx.accounts.config;
    config.admin = args.admin;
    config.genesis_hash = args.genesis_hash;
    config.attesters = args.attesters;
    config.threshold = args.threshold;
    config.attester_epoch = 0;
    config.release_delay = args.release_delay;
    config.claim_window = args.claim_window;
    config.bump = ctx.bumps.config;
    emit!(ConfigInitialized {
        admin: config.admin,
        upgrade_authority: ctx.accounts.authority.key(),
        threshold: config.threshold,
        attesters: config.attesters.len() as u8,
    });
    Ok(())
}
