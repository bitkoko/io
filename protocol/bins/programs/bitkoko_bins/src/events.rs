use anchor_lang::prelude::*;

#[event]
pub struct IntakePauseSet {
    pub paused: bool,
}

#[event]
pub struct BinActivated {
    pub bin: Pubkey,
    pub asset: Pubkey,
    pub campaign: Pubkey,
    pub cost: u64,
    /// Where the Bin goes if nobody holds a token any more (§4.5, §4.9).
    pub recovery: Pubkey,
}

#[event]
pub struct PermitCreated {
    pub permit: Pubkey,
    pub source_asset: Pubkey,
    pub owner: Pubkey,
    pub reward: u64,
    pub deadline: i64,
    pub revision: u32,
}

#[event]
pub struct TokenPermitCreated {
    pub permit: Pubkey,
    pub mint: Pubkey,
    pub owner: Pubkey,
    pub amount: u64,
    pub reward: u64,
    pub deadline: i64,
    pub revision: u32,
}

/// A `Permit` or `TokenPermit` that can no longer pay; `replaced_by` is its next revision, if any.
#[event]
pub struct PermitRevoked {
    pub permit: Pubkey,
    pub replaced_by: Option<Pubkey>,
}

#[event]
pub struct ConfigInitialized {
    pub admin: Pubkey,
    pub reward_mint: Pubkey,
    pub upgrade_authority: Pubkey,
}

#[event]
pub struct AssetRetired {
    pub bin: Pubkey,
    pub receipt: Pubkey,
    pub source_asset: Pubkey,
    pub owner: Pubkey,
    pub method: u8,
    pub amount: u64,
    pub reward: u64,
    pub sequence: u64,
    pub history_head: [u8; 32],
}

#[event]
pub struct CampaignClosed {
    pub bin: Pubkey,
    pub paid: u64,
    pub burned_at_close: u64,
    /// The supply left after the close burn, or 0 when the Bin was returned because nobody holds
    /// a token. The most a redemption can burn: it burns only what is outstanding then (D2 Part 1).
    pub cost: u64,
    pub returned_to_recovery: bool,
}

/// The Bin left the vault for its recovery recipient because no token was outstanding: at the
/// close (§4.5) or afterwards (§4.9).
#[event]
pub struct BinReturned {
    pub bin: Pubkey,
    pub recovery: Pubkey,
}

#[event]
pub struct BinRedeemed {
    pub bin: Pubkey,
    pub redeemer: Pubkey,
    pub recipient: Pubkey,
    pub amount: u64,
}
