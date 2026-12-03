use anchor_lang::prelude::*;

#[error_code]
pub enum BinsError {
    #[msg("Signer is not the admin")]
    NotAdmin,
    #[msg("This deployment already has a Bin")]
    BinAlreadyActivated,
    #[msg("Bin cost must be above zero")]
    ZeroCost,
    #[msg("Reward must be above zero")]
    ZeroReward,
    #[msg("Account is not a Metaplex Core asset")]
    NotCoreAsset,
    #[msg("Asset has plugins, external plugins or a collection")]
    UnsupportedAssetProfile,
    #[msg("Asset is not owned by the expected wallet")]
    WrongAssetOwner,
    #[msg("Asset owner after transfer is not the expected owner")]
    CustodyNotVerified,
    #[msg("Reward mint must have 0 decimals, no authorities and supply equal to the cost")]
    BadRewardMint,
    #[msg("Reserve balance does not equal the cost")]
    ReserveMismatch,
    #[msg("Intake is paused")]
    IntakePaused,
    #[msg("Bin is not active")]
    BinNotActive,
    #[msg("Campaign is not active")]
    CampaignNotActive,
    #[msg("Account does not belong to this deployment's Bin")]
    WrongBin,
    #[msg("Permit was already used")]
    PermitUsed,
    #[msg("Permit deadline has passed")]
    PermitExpired,
    #[msg("Deadline must be in the future")]
    DeadlineInPast,
    #[msg("Campaign budget cannot cover this reward")]
    BudgetExhausted,
    #[msg("The Bin cannot be retired into itself")]
    CannotRetireBin,
    #[msg("Source asset is not in Core's burned state after the burn")]
    BurnNotVerified,
    #[msg("Only the admin may close before close_after")]
    CloseNotYetAllowed,
    #[msg("Redemption opens when the campaign is closed or fully paid")]
    RedemptionNotOpen,
    #[msg("Token account holds less than the Bin's cost")]
    InsufficientTokens,
    #[msg("Arithmetic overflow")]
    MathOverflow,
    // Added with the intake adapters (§4.7, §4.8). New codes go last so earlier codes keep their numbers.
    #[msg("Not a Token Metadata NFT: needs its metadata and master edition, 0 decimals and supply 1")]
    NotMetadataNft,
    #[msg("The reward token cannot be retired")]
    RewardMintNotRetirable,
    #[msg("Amount must be above zero")]
    ZeroAmount,
    #[msg("Token account holds less than the permit's amount")]
    NotEnoughToRetire,
    #[msg("This mint is a Token Metadata NFT: retire it as an NFT, not as tokens")]
    NftNotRetirableAsTokens,
    // Added after the step 5k review.
    #[msg("The Bin's update authority must be the admin or none")]
    BinUpdateAuthority,
    #[msg("The Bin cannot be delivered to this address")]
    RecipientNotAllowed,
    #[msg("close_after must be in the future and at most a year away")]
    CloseAfterOutOfRange,
    // Added with the initializer and permit revisions (2026-11-10).
    #[msg("Signer is not the program's upgrade authority")]
    NotUpgradeAuthority,
    #[msg("Permit was revoked")]
    PermitRevoked,
    // Added with D2 Part 1 (2026-11-10).
    #[msg("No redemption tokens are outstanding")]
    NothingOutstanding,
    // Added with the step 5u review fixes (2026-11-12).
    #[msg("The admin must not be the program's upgrade authority")]
    AdminIsUpgradeAuthority,
    #[msg("Redemption would burn more tokens than the redeemer allowed")]
    BurnAboveMaximum,
    #[msg("Redemption tokens are still outstanding")]
    TokensOutstanding,
    // Added with the migrated-artwork profile (2026-11-27).
    #[msg("Pass the Bin's collection account for an asset in a collection, and only then")]
    CollectionAccountMismatch,
    #[msg("The Bin's collection must be sealed")]
    CollectionNotSealed,
    #[msg("An asset in a collection must have its name and link locked (ImmutableMetadata)")]
    MetadataNotLocked,
    #[msg("The asset or its collection has a plugin the Bin profile refuses")]
    PluginNotAllowed,
}
