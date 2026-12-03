use anchor_lang::prelude::*;
use mpl_core::instructions::UpdateCollectionV1CpiBuilder;

use crate::error::GatewayError;
use crate::events::RouteSealed;
use crate::state::{Config, Route};
use crate::{SEALED_AUTHORITY, SEED_PREFIX};

/// §8: once a closed route's claim window has passed (counted from the close, and again from any resume after a
/// pause) and every migration registered on it is settled, the route hands its collection's update authority to the
/// sealed key, which nobody can sign for. Core then refuses any new piece and any change to the collection, for good.
/// Anyone can submit it; its outcome is fixed. A timer alone would not do: a holder who registered and retired before
/// the close but has not claimed yet must still be able to (Codex re-review R1).
#[derive(Accounts)]
pub struct SealRoute<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [SEED_PREFIX, b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(seeds = [SEED_PREFIX, b"route", collection.key().as_ref()], bump = route.bump, has_one = collection)]
    pub route: Account<'info, Route>,
    /// CHECK: the route's collection (has_one above); Core checks the rest.
    #[account(mut)]
    pub collection: UncheckedAccount<'info>,
    /// CHECK: the sealed key, by address.
    #[account(address = SEALED_AUTHORITY)]
    pub sealed_authority: UncheckedAccount<'info>,
    /// CHECK: Metaplex Core.
    #[account(address = mpl_core::ID)]
    pub core_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<SealRoute>) -> Result<()> {
    let accounts = &ctx.accounts;
    let route = &accounts.route;
    require!(route.closed_at != 0, GatewayError::RouteNotClosed);
    require!(!route.paused, GatewayError::RoutePaused);
    let now = Clock::get()?.unix_timestamp;
    require!(now >= route.closed_at.max(route.resumed_at) + accounts.config.claim_window, GatewayError::ClaimWindowOpen);
    // Every migration registered before the close is settled: claimed in full, or shown to hold no more (re-review R1).
    require!(route.pending == 0, GatewayError::MigrationsPending);

    let collection_key = accounts.collection.key();
    let seeds: &[&[u8]] = &[SEED_PREFIX, b"route", collection_key.as_ref(), &[route.bump]];
    UpdateCollectionV1CpiBuilder::new(&accounts.core_program.to_account_info())
        .collection(&accounts.collection.to_account_info())
        .payer(&accounts.payer.to_account_info())
        .authority(Some(&accounts.route.to_account_info()))
        .new_update_authority(Some(&accounts.sealed_authority.to_account_info()))
        .system_program(&accounts.system_program.to_account_info())
        .invoke_signed(&[seeds])?;
    emit!(RouteSealed { route: route.key(), collection: collection_key });
    Ok(())
}
