//! Accounts (GATEWAY-SPEC §5). Every seed list starts with `SEED_PREFIX` (b"bkgw-v1").

use anchor_lang::prelude::*;

use crate::encoding::{STANDARD_ERC1155, STANDARD_ERC721};
use crate::error::GatewayError;
use crate::MAX_ATTESTERS;

/// One per deployment: who administers it, which cluster it is on, and who attests Ethereum facts.
#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    /// The cluster's genesis hash, given at initialisation: a program cannot read it (§3).
    pub genesis_hash: [u8; 32],
    /// ed25519 keys of the attesters.
    #[max_len(MAX_ATTESTERS)]
    pub attesters: Vec<[u8; 32]>,
    /// How many distinct attesters must sign one statement.
    pub threshold: u8,
    /// Changes whenever the attesters change, so a statement recorded under a replaced set can no longer be used.
    pub attester_epoch: u32,
    /// Seconds a release of a remote offer would wait before it takes effect (§7). For amendment A5, which is not built:
    /// no instruction reads it, and it protects no migration.
    pub release_delay: i64,
    /// Seconds claims stay open after a route closes (and after any resume from a pause) before it can be sealed
    /// (§8). At least `MIN_MAINNET_CLAIM_WINDOW` on mainnet.
    pub claim_window: i64,
    pub bump: u8,
}

/// A new attester set the admin proposed, waiting out the claim window before it can take effect (§9). It exists only
/// while it waits, so whether a change is coming, which, and from when, is one account to read.
#[account]
#[derive(InitSpace)]
pub struct AttesterChange {
    #[max_len(MAX_ATTESTERS)]
    pub attesters: Vec<[u8; 32]>,
    pub threshold: u8,
    /// `Config::attester_epoch` when it was proposed. It cannot replace any later set.
    pub attester_epoch: u32,
    pub effective_at: i64,
    pub bump: u8,
}

/// How a reviewed source contract's tokens are counted, and who may open routes on it (§2, §6).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum SourceKind {
    /// ERC-721: one copy per token. The admin registers its routes after the review.
    Erc721,
    /// ERC-1155 with a fixed copy limit per token. The admin registers its routes after the review.
    Erc1155 { copies_per_token: u64 },
    /// ERC-1155 whose token IDs encode their creator (top 160 bits) and maximum supply (low 40 bits), as on the
    /// OpenSea Shared Storefront. The creator's signature alone opens a route, for their own token IDs only.
    CreatorEncoded1155,
}

impl SourceKind {
    pub fn standard(&self) -> u8 {
        match self {
            SourceKind::Erc721 => STANDARD_ERC721,
            _ => STANDARD_ERC1155,
        }
    }
}

/// A source contract that passed the review of §2. Only reviewed contracts get routes.
#[account]
#[derive(InitSpace)]
pub struct SourceContract {
    pub chain_id: u64,
    pub contract: [u8; 20],
    pub kind: SourceKind,
    /// sha256 of the review record in the repository, so the route can be traced to why the contract was accepted.
    pub review_sha256: [u8; 32],
    pub bump: u8,
}

/// A migration route: one source contract (and, for creator-encoded IDs, one creator) into one Core collection.
#[account]
#[derive(InitSpace)]
pub struct Route {
    pub collection: Pubkey,
    pub chain_id: u64,
    pub contract: [u8; 20],
    pub kind: SourceKind,
    /// The Ethereum creator who signed the route authorization.
    pub creator: [u8; 20],
    /// The creator's Solana wallet, which signed the route and alone can close it (§8). The collection's update
    /// authority is the route itself until the route is sealed, so nobody can stop the Gateway minting what was
    /// retired before the close.
    pub collection_authority: Pubkey,
    /// Adds metadata sets (§6).
    pub metadata_authority: Pubkey,
    /// 0 when the collection has no royalties.
    pub royalty_basis_points: u16,
    pub royalty_wallet: Pubkey,
    pub collection_metadata_sha256: [u8; 32],
    /// The EIP-191 digest the creator signed, so anyone can check the authorization later.
    pub authorization_digest: [u8; 32],
    pub nonce: u64,
    /// How many metadata sets exist; the next one's index.
    pub metadata_sets: u32,
    pub paused: bool,
    /// When the creator closed the route to new retirements; 0 while it is open.
    pub closed_at: i64,
    /// When the admin last resumed it from a pause; the claim window restarts then, so a pause cannot eat it.
    pub resumed_at: i64,
    /// Registered migrations not settled yet. The route cannot be sealed while any is pending (Codex re-review R1).
    pub pending: u64,
    pub bump: u8,
}

/// An append-only approval of successor metadata: a Merkle root over metadata leaves (§6).
#[account]
#[derive(InitSpace)]
pub struct MetadataSet {
    pub route: Pubkey,
    pub index: u32,
    pub root: [u8; 32],
    pub bump: u8,
}

/// One registered migration: created by `reserve_migration` before the original is retired, then what has been
/// claimed against its retirement address (§5). It never expires. While it is not settled, its route cannot be
/// sealed, so a retirement registered before the route closed can always be claimed.
#[account]
#[derive(InitSpace)]
pub struct MigrationLedger {
    pub retirement_address: [u8; 20],
    pub route: Pubkey,
    pub recipient: Pubkey,
    pub token_id: [u8; 32],
    pub claimed: u64,
    /// Everything it can ever claim is claimed (the token's copy limit), or the attesters showed, after the route's
    /// claim window, that its retirement address holds no more than was claimed.
    pub settled: bool,
    pub bump: u8,
}

/// A balance statement (§4) that a threshold of the attesters signed, recorded once per attester set so claims can
/// rely on it. Its address includes the attester epoch: after the attesters change, the current set can record the
/// same statement again. Recording and claiming are separate transactions because the signatures and a claim do not
/// fit in one (§5).
#[account]
#[derive(InitSpace)]
pub struct RecordedStatement {
    pub digest: [u8; 32],
    pub chain_id: u64,
    pub contract: [u8; 20],
    pub standard: u8,
    pub token_id: [u8; 32],
    pub holder: [u8; 20],
    pub quantity: u64,
    pub block_number: u64,
    pub block_hash: [u8; 32],
    pub block_timestamp: u64,
    pub next_block_timestamp: u64,
    /// The attester set it was recorded under (`Config::attester_epoch`).
    pub attester_epoch: u32,
    pub bump: u8,
}

impl RecordedStatement {
    /// The statement's block time, once Solana's clock has reached it. Attesters only sign about finalized blocks, so a
    /// later time is never a true one; accepted, it would settle a migration before its claim window had passed (§8) and
    /// outlive `MAX_STATEMENT_AGE` (Grok's audit of 14fd3f1, M-2).
    pub fn block_time(&self, now: i64) -> Result<i64> {
        match i64::try_from(self.block_timestamp) {
            Ok(time) if time <= now => Ok(time),
            _ => err!(GatewayError::StatementFromFuture),
        }
    }
}
