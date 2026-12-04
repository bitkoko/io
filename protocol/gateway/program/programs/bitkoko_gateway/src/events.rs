use anchor_lang::prelude::*;

#[event]
pub struct ConfigInitialized {
    pub admin: Pubkey,
    pub upgrade_authority: Pubkey,
    pub threshold: u8,
    pub attesters: u8,
}

#[event]
pub struct AttestersSet {
    pub threshold: u8,
    pub attesters: u8,
}

#[event]
pub struct AttesterChangeProposed {
    pub threshold: u8,
    pub attesters: Vec<[u8; 32]>,
    /// The earliest it can take effect.
    pub effective_at: i64,
}

#[event]
pub struct AttesterChangeCancelled {
    pub effective_at: i64,
}

#[event]
pub struct SourceAdded {
    pub chain_id: u64,
    pub contract: [u8; 20],
    pub review_sha256: [u8; 32],
}

#[event]
pub struct RouteRegistered {
    pub route: Pubkey,
    pub collection: Pubkey,
    pub creator: [u8; 20],
    pub authorization_digest: [u8; 32],
}

#[event]
pub struct MetadataSetAdded {
    pub route: Pubkey,
    pub index: u32,
    pub root: [u8; 32],
}

#[event]
pub struct RoutePauseSet {
    pub route: Pubkey,
    pub paused: bool,
}

#[event]
pub struct Migrated {
    pub route: Pubkey,
    pub retirement_address: [u8; 20],
    pub recipient: Pubkey,
    pub token_id: [u8; 32],
    pub first_copy: u64,
    pub count: u8,
    pub block_number: u64,
    pub block_hash: [u8; 32],
}

#[event]
pub struct StatementRecorded {
    pub statement: Pubkey,
    pub digest: [u8; 32],
    pub holder: [u8; 20],
    pub quantity: u64,
    pub block_number: u64,
}

#[event]
pub struct RouteClosed {
    pub route: Pubkey,
    pub closed_at: i64,
    /// The earliest the route can be sealed, if it is not paused before then.
    pub sealable_from: i64,
}

#[event]
pub struct RouteSealed {
    pub route: Pubkey,
    pub collection: Pubkey,
}

#[event]
pub struct MigrationReserved {
    pub route: Pubkey,
    pub retirement_address: [u8; 20],
    pub recipient: Pubkey,
    pub token_id: [u8; 32],
}

#[event]
pub struct MigrationSettled {
    pub route: Pubkey,
    pub retirement_address: [u8; 20],
    pub claimed: u64,
}

