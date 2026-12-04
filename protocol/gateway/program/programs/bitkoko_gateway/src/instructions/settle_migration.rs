use anchor_lang::prelude::*;

use crate::error::GatewayError;
use crate::events::MigrationSettled;
use crate::state::{Config, MigrationLedger, RecordedStatement, Route};
use crate::SEED_PREFIX;

/// §8: settles a registered migration on a closed route, so it stops holding the route open. The proof is a
/// statement the attesters signed (recorded under the current set) about a block after the route's claim window
/// (from the close and from any resume; never while paused):
/// its retirement address held no more than was claimed then. So a holder who never retired (quantity 0) or who has
/// claimed everything is settled, and one with anything left to claim is not: anyone can claim it for them first,
/// since successors always go to the recipient the retirement address commits to. Anyone can submit it.
#[derive(Accounts)]
pub struct SettleMigration<'info> {
    #[account(seeds = [SEED_PREFIX, b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_PREFIX, b"route", route.collection.as_ref()], bump = route.bump)]
    pub route: Box<Account<'info, Route>>,
    #[account(mut, seeds = [SEED_PREFIX, b"ledger", ledger.retirement_address.as_ref()], bump = ledger.bump, has_one = route @ GatewayError::WrongReservation)]
    pub ledger: Box<Account<'info, MigrationLedger>>,
    #[account(seeds = [SEED_PREFIX, b"statement", statement.digest.as_ref(), &statement.attester_epoch.to_le_bytes()], bump = statement.bump)]
    pub statement: Box<Account<'info, RecordedStatement>>,
}

pub fn handler(ctx: Context<SettleMigration>) -> Result<()> {
    let accounts = &ctx.accounts;
    let (route, ledger, statement, config) = (&accounts.route, &accounts.ledger, &accounts.statement, &accounts.config);
    require!(route.closed_at != 0, GatewayError::RouteNotClosedForSettlement);
    // The same window and pause rule as sealing (Codex review of 1889b20, S2): nothing settles while the admin has
    // the route paused, and a resume restarts the window.
    require!(!route.paused, GatewayError::RoutePaused);
    require!(!ledger.settled, GatewayError::AlreadySettled);
    require!(statement.attester_epoch == config.attester_epoch, GatewayError::StaleStatement);
    require!(statement.holder == ledger.retirement_address, GatewayError::WrongRetirementAddress);
    require!(
        statement.chain_id == route.chain_id
            && statement.contract == route.contract
            && statement.standard == route.kind.standard()
            && statement.token_id == ledger.token_id,
        GatewayError::WrongSource
    );
    // About the state after the window, counted from the close and from any resume. A retirement sent through the
    // retirement router carries a deadline shorter than the window, so by then it has landed or can never land (§3).
    // The block's time must also have come on Solana: a signature over a later one would settle inside the window.
    let cutoff = route.closed_at.max(route.resumed_at) + config.claim_window;
    require!(statement.block_time(Clock::get()?.unix_timestamp)? >= cutoff, GatewayError::StatementBeforeCutoff);
    require!(statement.quantity <= ledger.claimed, GatewayError::UnclaimedBalance);

    let (route_key, retirement, claimed) = (route.key(), ledger.retirement_address, ledger.claimed);
    ctx.accounts.ledger.settled = true;
    let route = &mut ctx.accounts.route;
    route.pending = route.pending.checked_sub(1).ok_or(error!(GatewayError::AlreadySettled))?;
    emit!(MigrationSettled { route: route_key, retirement_address: retirement, claimed });
    Ok(())
}
