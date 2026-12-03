use anchor_lang::prelude::*;

use crate::error::GatewayError;
use crate::events::MetadataSetAdded;
use crate::state::{MetadataSet, Route};
use crate::SEED_PREFIX;

/// The route's metadata authority approves a set of successor metadata (§6). Sets are append-only: there is no
/// instruction that changes or removes one, so an approval a holder relied on cannot be withdrawn.
#[derive(Accounts)]
pub struct AddMetadataSet<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub metadata_authority: Signer<'info>,
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"route", route.collection.as_ref()],
        bump = route.bump,
        has_one = metadata_authority @ GatewayError::NotMetadataAuthority
    )]
    pub route: Account<'info, Route>,
    #[account(
        init,
        payer = payer,
        space = 8 + MetadataSet::INIT_SPACE,
        seeds = [SEED_PREFIX, b"metadata-set", route.key().as_ref(), &route.metadata_sets.to_le_bytes()],
        bump
    )]
    pub metadata_set: Account<'info, MetadataSet>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<AddMetadataSet>, root: [u8; 32]) -> Result<()> {
    let route = &mut ctx.accounts.route;
    let set = &mut ctx.accounts.metadata_set;
    set.route = route.key();
    set.index = route.metadata_sets;
    set.root = root;
    set.bump = ctx.bumps.metadata_set;
    route.metadata_sets += 1;
    emit!(MetadataSetAdded { route: set.route, index: set.index, root });
    Ok(())
}
