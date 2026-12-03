use anchor_lang::prelude::*;

/// `["bins-v1","config"]`. One per deployment (§2).
#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub reward_mint: Pubkey,
    /// The one Bin of this deployment; `Pubkey::default()` until activation.
    pub bin: Pubkey,
    pub intake_paused: bool,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum BinStatus {
    Active,
    Redeemed,
    /// No token was outstanding, so the asset went to the Bin's recovery recipient (§4.5, §4.9).
    Returned,
}

/// `["bins-v1","bin", asset]`. The Bin PDA owns the Core asset: it is the vault (§2).
#[account]
#[derive(InitSpace)]
pub struct Bin {
    pub asset: Pubkey,
    pub campaign: Pubkey,
    /// Fixed at activation and disclosed in `BinActivated`: receives the Bin if every token is
    /// burned or returned to the reserve (§4.5, §4.9). Never an address of this deployment.
    pub recovery: Pubkey,
    /// C at activation; set once by `close_campaign` to the supply left after it burns the
    /// reserve (D1). The most a redemption can burn: it burns the tokens outstanding at the time,
    /// which only holder burns and transfers to the reserve make fewer (§4.6).
    pub cost: u64,
    pub terms_hash: [u8; 32],
    pub status: BinStatus,
    pub receipt_count: u64,
    pub history_head: [u8; 32],
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum CampaignStatus {
    Active,
    Closed,
}

/// `["bins-v1","campaign", bin]`. One per Bin in v0 (§2). While active, B = U + P (§5).
#[account]
#[derive(InitSpace)]
pub struct Campaign {
    pub bin: Pubkey,
    pub reward_mint: Pubkey,
    pub reserve: Pubkey,
    /// B: the whole supply, C.
    pub budget: u64,
    /// U: still payable.
    pub unallocated: u64,
    /// P: paid to retirers.
    pub paid: u64,
    pub burned_at_close: u64,
    /// After this unix time anyone may close; the admin may close at any time.
    pub close_after: i64,
    pub status: CampaignStatus,
    pub bump: u8,
}

/// `["bins-v1","permit", campaign, source_asset, revision]`, `revision` as 4 little-endian bytes.
/// Its terms never change: `used` and `revoked` are the only fields ever written after creation,
/// and only one of them (§2, §4.3). A correction is a new revision; the old one is revoked.
#[account]
#[derive(InitSpace)]
pub struct Permit {
    pub campaign: Pubkey,
    pub source_asset: Pubkey,
    pub owner: Pubkey,
    pub reward: u64,
    pub deadline: i64,
    pub terms_hash: [u8; 32],
    pub used: bool,
    /// 0 for the permit `create_permit` issues; each `replace_permit` adds one.
    pub revision: u32,
    /// Set by `revoke_permit` or `replace_permit`; a revoked permit never pays.
    pub revoked: bool,
    pub bump: u8,
}

/// `["bins-v1","token-permit", campaign, mint, owner, revision]`. Allowlists one owner to retire
/// exactly `amount` raw units of one SPL token mint at a fixed reward (§4.8). Revised like a
/// `Permit`: terms never change, and a correction is a new revision with the same mint and owner.
#[account]
#[derive(InitSpace)]
pub struct TokenPermit {
    pub campaign: Pubkey,
    pub mint: Pubkey,
    pub owner: Pubkey,
    /// Raw units (the mint's smallest unit) burned at intake, exactly.
    pub amount: u64,
    pub reward: u64,
    pub deadline: i64,
    pub terms_hash: [u8; 32],
    pub used: bool,
    pub revision: u32,
    pub revoked: bool,
    pub bump: u8,
}

/// One per intake; never edited (§2, §6). Its address is `["bins-v1","receipt", source]` for a
/// Core asset or a Token Metadata NFT (source = asset or mint), and
/// `["bins-v1","token-receipt", token_permit]` for SPL tokens, whose balances have no address.
#[account]
#[derive(InitSpace)]
pub struct RetirementReceipt {
    pub bin: Pubkey,
    pub campaign: Pubkey,
    /// The `Permit` or `TokenPermit` that allowed this intake.
    pub permit: Pubkey,
    /// The Core asset, or the mint of a Token Metadata NFT or of SPL tokens.
    pub source_asset: Pubkey,
    pub owner: Pubkey,
    pub recipient: Pubkey,
    pub reward: u64,
    /// `METHOD_*` in lib.rs.
    pub method: u8,
    /// Units destroyed: 1 for an NFT, the permit's raw amount for SPL tokens.
    pub amount: u64,
    pub slot: u64,
    pub timestamp: i64,
    pub terms_hash: [u8; 32],
    pub sequence: u64,
    pub prior_head: [u8; 32],
    pub bump: u8,
}

/// `["bins-v1","redemption", bin]`. Exists only if the Bin was redeemed (§2).
#[account]
#[derive(InitSpace)]
pub struct RedemptionReceipt {
    pub bin: Pubkey,
    pub redeemer: Pubkey,
    pub recipient: Pubkey,
    pub amount: u64,
    pub slot: u64,
    pub timestamp: i64,
    pub bump: u8,
}
