use anchor_lang::prelude::*;

use crate::error::GatewayError;
use crate::events::SourceAdded;
use crate::state::{Config, SourceContract, SourceKind};
use crate::SEED_PREFIX;

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct AddSourceArgs {
    pub chain_id: u64,
    pub contract: [u8; 20],
    pub kind: SourceKind,
    pub review_sha256: [u8; 32],
}

/// The admin records a source contract that passed the review of GATEWAY-SPEC §2. Nothing else gets routes.
#[derive(Accounts)]
#[instruction(args: AddSourceArgs)]
pub struct AddSource<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [SEED_PREFIX, b"config"], bump = config.bump, has_one = admin @ GatewayError::NotAdmin)]
    pub config: Account<'info, Config>,
    #[account(
        init,
        payer = admin,
        space = 8 + SourceContract::INIT_SPACE,
        seeds = [SEED_PREFIX, b"source", &args.chain_id.to_be_bytes(), &args.contract],
        bump
    )]
    pub source: Account<'info, SourceContract>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<AddSource>, args: AddSourceArgs) -> Result<()> {
    if let SourceKind::Erc1155 { copies_per_token } = args.kind {
        require!(copies_per_token >= 1, GatewayError::BadSourceKind);
    }
    let source = &mut ctx.accounts.source;
    source.chain_id = args.chain_id;
    source.contract = args.contract;
    source.kind = args.kind;
    source.review_sha256 = args.review_sha256;
    source.bump = ctx.bumps.source;
    emit!(SourceAdded { chain_id: args.chain_id, contract: args.contract, review_sha256: args.review_sha256 });
    Ok(())
}
