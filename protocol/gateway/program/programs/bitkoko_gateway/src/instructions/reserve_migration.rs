use anchor_lang::prelude::*;

use crate::encoding::{metadata_leaf_hash, retirement_address, verify_merkle_proof, SourceToken, PURPOSE_MIGRATE};
use crate::error::GatewayError;
use crate::events::MigrationReserved;
use crate::instructions::claim_migration::copy_limit;
use crate::state::{Config, MetadataSet, MigrationLedger, Route};
use crate::{MAX_CLAIM_METADATA_BYTES, MAX_NAME_LEN, MAX_PROOF_LEN, MAX_URI_LEN, SEED_PREFIX};

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct ReserveArgs {
    /// The retirement address this route, recipient and token derive (§3); the program recomputes and compares it.
    pub retirement_address: [u8; 20],
    pub token_id: [u8; 32],
    /// The approved metadata the successor will carry, and its proof against metadata set `set_index` (§6).
    pub set_index: u32,
    pub name: String,
    pub uri: String,
    pub content_sha256: [u8; 32],
    pub proof: Vec<[u8; 32]>,
}

/// §5: registers a migration before its original is retired. The ledger is created and the route counts it as
/// pending: a registered migration can always be claimed until it is settled, and the route cannot be sealed before
/// (Codex re-review R1). Its metadata is checked here against the claim's own limits (UTF-8 bytes) and the approved
/// set, so a registered migration cannot fail its claim on metadata (re-review R2). Only while the route is open and
/// not paused. Anyone can pay for it; the successor always goes to the recipient the retirement address commits to.
#[derive(Accounts)]
#[instruction(args: ReserveArgs)]
pub struct ReserveMigration<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [SEED_PREFIX, b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_PREFIX, b"route", route.collection.as_ref()], bump = route.bump)]
    pub route: Box<Account<'info, Route>>,
    #[account(seeds = [SEED_PREFIX, b"metadata-set", route.key().as_ref(), &args.set_index.to_le_bytes()], bump = metadata_set.bump)]
    pub metadata_set: Box<Account<'info, MetadataSet>>,
    /// CHECK: any wallet. The retirement address commits to it, and the successors go only to it.
    pub recipient: UncheckedAccount<'info>,
    #[account(
        init,
        payer = payer,
        space = 8 + MigrationLedger::INIT_SPACE,
        seeds = [SEED_PREFIX, b"ledger", args.retirement_address.as_ref()],
        bump
    )]
    pub ledger: Box<Account<'info, MigrationLedger>>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<ReserveMigration>, args: ReserveArgs) -> Result<()> {
    let route = &ctx.accounts.route;
    require!(route.closed_at == 0, GatewayError::RouteClosed);
    require!(!route.paused, GatewayError::RoutePaused);
    require!(
        args.name.len() <= MAX_NAME_LEN && args.uri.len() <= MAX_URI_LEN && args.proof.len() <= MAX_PROOF_LEN,
        GatewayError::TooLong
    );
    // Each within its limit, and together small enough for a one-copy claim's transaction.
    require!(args.name.len() + args.uri.len() + 32 * args.proof.len() <= MAX_CLAIM_METADATA_BYTES, GatewayError::TooLong);
    copy_limit(route, &args.token_id)?;

    let route_key = route.key();
    let recipient = ctx.accounts.recipient.key();
    let source = SourceToken { chain_id: route.chain_id, contract: route.contract, standard: route.kind.standard(), token_id: args.token_id };
    let config = &ctx.accounts.config;
    let expected = retirement_address(&config.genesis_hash, &crate::ID.to_bytes(), PURPOSE_MIGRATE, &route_key.to_bytes(), &recipient.to_bytes(), &source);
    require!(expected == args.retirement_address, GatewayError::WrongReservation);

    let leaf = metadata_leaf_hash(&route_key.to_bytes(), &source, &args.name, &args.uri, &args.content_sha256);
    require!(verify_merkle_proof(&leaf, &args.proof, &ctx.accounts.metadata_set.root), GatewayError::MetadataNotApproved);

    let ledger = &mut ctx.accounts.ledger;
    ledger.retirement_address = args.retirement_address;
    ledger.route = route_key;
    ledger.recipient = recipient;
    ledger.token_id = args.token_id;
    ledger.claimed = 0;
    ledger.settled = false;
    ledger.bump = ctx.bumps.ledger;
    let route = &mut ctx.accounts.route;
    route.pending = route.pending.checked_add(1).ok_or(error!(GatewayError::OverClaim))?;
    emit!(MigrationReserved { route: route_key, retirement_address: args.retirement_address, recipient, token_id: args.token_id });
    Ok(())
}
