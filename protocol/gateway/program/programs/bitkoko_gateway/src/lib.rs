//! Bitkoko Gateway, M2: migrate a retired Ethereum NFT to a Metaplex Core successor on Solana.
//!
//! The specification is `docs/GATEWAY-SPEC.md` (draft v1, for review); section numbers in comments refer to it.
//! A holder sends an Ethereum token to a retirement address that commits to this deployment, a route and a Solana
//! recipient. A threshold of attesters signs the address's balance at a finalized block. The Gateway checks the
//! signatures, the address, the approved metadata and its ledger, then mints locked Core successors into the
//! route's collection, whose update authority is the route itself until it is sealed (§8). It has no instruction that
//! changes a successor after creation (§5).

use anchor_lang::prelude::*;

pub mod attestation;
pub mod collection;
pub mod encoding;
pub mod error;
pub mod events;
pub mod instructions;
pub mod state;

pub use instructions::*;
pub use state::*;

declare_id!("DWTwJNJjRdnKXsWmjmYAS764GynVJssWq97WrCXkAiAf");

/// Every PDA seed list starts with this prefix (§5).
pub const SEED_PREFIX: &[u8] = b"bkgw-v1";
pub const MAX_ATTESTERS: usize = 10;
pub const MAX_COPIES_PER_CLAIM: u8 = 10;
pub const MAX_NAME_LEN: usize = 64;
pub const MAX_URI_LEN: usize = 200;
pub const MAX_PROOF_LEN: usize = 24;
/// Name, URI and proof together, in bytes: a one-copy claim carries them beside about 610 bytes of its own, and a
/// transaction holds 1,232. Checked when a migration is registered, before its original is retired (§5).
pub const MAX_CLAIM_METADATA_BYTES: usize = 600;

/// GATEWAY-SPEC §8: sha256("bitkoko/sealed-authority/v1") read as a public key. Off the curve: nobody can sign as it.
pub const SEALED_AUTHORITY: Pubkey = pubkey!("6aGDizjvzL3tU286NaHCpBxfoDUzTgmB4mt8mRycRFdr");
/// Mainnet's genesis hash. A deployment there must give holders at least `MIN_MAINNET_CLAIM_WINDOW` to claim.
pub const MAINNET_GENESIS: Pubkey = pubkey!("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
/// Seven days: after a route closes, how long claims stay open on mainnet at the least (§8, the claim window).
pub const MIN_MAINNET_CLAIM_WINDOW: i64 = 7 * 24 * 60 * 60;
/// On mainnet no single attester can prove a retirement: at least two must sign each statement (§9).
pub const MIN_MAINNET_THRESHOLD: u8 = 2;
/// Six hours: how old a statement's block may be, by Solana's clock, when a claim relies on it (§5). The attesters sign
/// nothing about an address that ever sent its token, so a retired original that is moved out again stops being claimable
/// within this time, whatever was signed before. An honest holder who comes back later asks for a new statement.
pub const MAX_STATEMENT_AGE: i64 = 6 * 60 * 60;

#[program]
pub mod bitkoko_gateway {
    use super::*;

    /// Once per deployment, by the upgrade authority: the admin, the cluster's genesis hash and the attesters.
    pub fn init_config(ctx: Context<InitConfig>, args: InitConfigArgs) -> Result<()> {
        instructions::init_config::handler(ctx, args)
    }

    /// The admin removes attesters or raises the threshold, at once (§9).
    pub fn set_attesters(ctx: Context<SetAttesters>, attesters: Vec<[u8; 32]>, threshold: u8) -> Result<()> {
        instructions::set_attesters::handler(ctx, attesters, threshold)
    }

    /// The admin proposes any other attester set. It can take effect after the claim window (§9).
    pub fn propose_attesters(ctx: Context<ProposeAttesters>, attesters: Vec<[u8; 32]>, threshold: u8) -> Result<()> {
        instructions::change_attesters::propose(ctx, attesters, threshold)
    }

    /// The admin withdraws the proposed attester set.
    pub fn cancel_attester_change(ctx: Context<CancelAttesterChange>) -> Result<()> {
        instructions::change_attesters::cancel(ctx)
    }

    /// Anyone, once its wait is over: the proposed attester set takes effect.
    pub fn apply_attesters(ctx: Context<ApplyAttesters>) -> Result<()> {
        instructions::change_attesters::apply(ctx)
    }

    /// The admin records a reviewed source contract (§2).
    pub fn add_source(ctx: Context<AddSource>, args: AddSourceArgs) -> Result<()> {
        instructions::add_source::handler(ctx, args)
    }

    /// Opens a route, with the creator's Ethereum signature over its authorization (§6, §8).
    pub fn register_route(ctx: Context<RegisterRoute>, args: RegisterRouteArgs) -> Result<()> {
        instructions::register_route::handler(ctx, args)
    }

    /// The route's metadata authority approves a set of successor metadata (§6).
    pub fn add_metadata_set(ctx: Context<AddMetadataSet>, root: [u8; 32]) -> Result<()> {
        instructions::add_metadata_set::handler(ctx, root)
    }

    /// The admin pauses or resumes a route's claims.
    pub fn set_route_paused(ctx: Context<SetRoutePaused>, paused: bool) -> Result<()> {
        instructions::set_route_paused::handler(ctx, paused)
    }

    /// The creator's Solana wallet closes the route to new retirements; claims stay open for the claim window (§8).
    pub fn close_route(ctx: Context<CloseRoute>) -> Result<()> {
        instructions::close_route::handler(ctx)
    }

    /// Anyone, once a closed route's claim window has passed: the route hands the collection to the sealed key (§8).
    pub fn seal_route(ctx: Context<SealRoute>) -> Result<()> {
        instructions::seal_route::handler(ctx)
    }

    /// Registers a migration before its original is retired: the ledger is created, the route counts it as pending,
    /// and its approved metadata is checked against the claim's limits (§5).
    pub fn reserve_migration(ctx: Context<ReserveMigration>, args: ReserveArgs) -> Result<()> {
        instructions::reserve_migration::handler(ctx, args)
    }

    /// Anyone, after a closed route's claim window: a registered migration whose retirement address holds no more
    /// than was claimed is settled, and stops holding the route open (§8).
    pub fn settle_migration(ctx: Context<SettleMigration>) -> Result<()> {
        instructions::settle_migration::handler(ctx)
    }

    /// Records a balance statement that a threshold of the attesters signed (§4).
    pub fn record_statement(ctx: Context<RecordStatement>, args: StatementArgs) -> Result<()> {
        instructions::record_statement::handler(ctx, args)
    }

    /// Mints the successors of an attested retirement (§5).
    pub fn claim_migration<'info>(ctx: Context<'_, '_, 'info, 'info, ClaimMigration<'info>>, args: ClaimArgs) -> Result<()> {
        instructions::claim_migration::handler(ctx, args)
    }
}
