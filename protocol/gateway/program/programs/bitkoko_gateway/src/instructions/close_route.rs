use anchor_lang::prelude::*;

use crate::error::GatewayError;
use crate::events::RouteClosed;
use crate::state::{Config, Route};
use crate::SEED_PREFIX;

/// §8: the creator's Solana wallet closes the route to new retirements. Claims stay open: a holder who retired
/// before the close (or whose transfer was on its way) has the deployment's claim window to claim, and the route
/// cannot be sealed before it ends. Irreversible.
#[derive(Accounts)]
pub struct CloseRoute<'info> {
    pub collection_authority: Signer<'info>,
    #[account(seeds = [SEED_PREFIX, b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"route", route.collection.as_ref()],
        bump = route.bump,
        has_one = collection_authority @ GatewayError::NotCollectionAuthority
    )]
    pub route: Account<'info, Route>,
}

pub fn handler(ctx: Context<CloseRoute>) -> Result<()> {
    let route = &mut ctx.accounts.route;
    require!(route.closed_at == 0, GatewayError::RouteAlreadyClosed);
    let now = Clock::get()?.unix_timestamp;
    route.closed_at = now;
    emit!(RouteClosed { route: route.key(), closed_at: now, sealable_from: now.max(route.resumed_at) + ctx.accounts.config.claim_window });
    Ok(())
}
