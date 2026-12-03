use anchor_lang::prelude::*;

use crate::error::GatewayError;
use crate::events::RoutePauseSet;
use crate::state::{Config, Route};
use crate::SEED_PREFIX;

/// The admin pauses or resumes a route's claims, for example while an incident (§4, the outflow rule) is resolved.
/// A resume restarts a closed route's claim window, so a pause can delay its seal but never shorten the time holders
/// have to claim.
#[derive(Accounts)]
pub struct SetRoutePaused<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [SEED_PREFIX, b"config"], bump = config.bump, has_one = admin @ GatewayError::NotAdmin)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SEED_PREFIX, b"route", route.collection.as_ref()], bump = route.bump)]
    pub route: Account<'info, Route>,
}

pub fn handler(ctx: Context<SetRoutePaused>, paused: bool) -> Result<()> {
    let route = &mut ctx.accounts.route;
    if route.paused && !paused {
        route.resumed_at = Clock::get()?.unix_timestamp;
    }
    route.paused = paused;
    emit!(RoutePauseSet { route: ctx.accounts.route.key(), paused });
    Ok(())
}
