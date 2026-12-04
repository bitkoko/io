use anchor_lang::prelude::*;

#[error_code]
pub enum GatewayError {
    #[msg("Only the program's upgrade authority can initialise the Gateway")]
    NotUpgradeAuthority,
    #[msg("The admin must be a different key from the upgrade authority")]
    AdminIsUpgradeAuthority,
    #[msg("Attesters: 1 to 10 distinct non-zero keys, and a threshold from 1 to their number")]
    BadAttesterSet,
    #[msg("The release delay cannot be negative")]
    BadReleaseDelay,
    #[msg("Only the admin can do this")]
    NotAdmin,
    #[msg("Only the route's metadata authority can add metadata sets")]
    NotMetadataAuthority,
    #[msg("An ERC-1155 source needs a copy limit of at least 1")]
    BadSourceKind,
    #[msg("The account is not a Metaplex Core collection")]
    NotCoreCollection,
    #[msg("The collection does not have the route shape of GATEWAY-SPEC §8")]
    CollectionShape,
    #[msg("The collection already has pieces; a route starts from an empty collection")]
    CollectionAlreadyMinted,
    #[msg("The collection's update authority is not this route")]
    WrongCollectionAuthority,
    #[msg("The collection's name or URI contains a line break")]
    LineBreak,
    #[msg("The route authorization is not signed by the named creator (or its signature is malformed or high-S)")]
    BadCreatorSignature,
    #[msg("Routes on this source are registered by the admin, after its review")]
    AdminRequired,
    #[msg("The route is paused")]
    RoutePaused,
    #[msg("A claim mints 1 to 10 copies")]
    BadCount,
    #[msg("The token ID's encoded creator is not this route's creator")]
    WrongCreator,
    #[msg("The token ID allows no copies")]
    NoCopiesAllowed,
    #[msg("The statement's holder is not the retirement address for this route, recipient and token")]
    WrongRetirementAddress,
    #[msg("Not enough configured attesters signed this statement")]
    NotEnoughAttesters,
    #[msg("More copies than the statement proves, or than the token allows")]
    OverClaim,
    #[msg("The metadata is not in this metadata set")]
    MetadataNotApproved,
    #[msg("The name, URI or proof is too long")]
    TooLong,
    #[msg("An external plugin adapter (a possible transfer veto) is attached to the collection")]
    TransferVetoAttached,
    #[msg("A successor account is missing or is not the expected address")]
    WrongSuccessorAccount,
    #[msg("The digest given is not the statement's digest")]
    WrongDigest,
    #[msg("The statement is about another source contract or standard than this route's")]
    WrongSource,
    #[msg("The statement was recorded under an attester set that has since been replaced")]
    StaleStatement,
    #[msg("The claim window cannot be negative, and is at least seven days on mainnet")]
    ClaimWindowTooShort,
    #[msg("Only the route's collection authority (the creator's Solana wallet) can close it")]
    NotCollectionAuthority,
    #[msg("The route is already closed")]
    RouteAlreadyClosed,
    #[msg("Only a closed route can be sealed")]
    RouteNotClosed,
    #[msg("The route's claim window has not passed yet")]
    ClaimWindowOpen,
    #[msg("The route is sealed: no successor can be minted into its collection any more")]
    RouteSealed,
    #[msg("The route is closed: no new migration can be registered on it")]
    RouteClosed,
    #[msg("The retirement address given is not the one this route, recipient and token derive")]
    WrongReservation,
    #[msg("Registered migrations on this route are not settled yet; it cannot be sealed until they are")]
    MigrationsPending,
    #[msg("This migration is settled already")]
    AlreadySettled,
    #[msg("Only a closed route's migrations are settled")]
    RouteNotClosedForSettlement,
    #[msg("A settling statement must be about a block after the route's claim window")]
    StatementBeforeCutoff,
    #[msg("The retirement address holds more than was claimed: claim it (anyone can, for its recipient) before settling")]
    UnclaimedBalance,
    #[msg("The statement is about a block more than six hours old: ask the attesters for a new one")]
    StatementExpired,
    #[msg("The statement is about a block Solana's clock has not reached")]
    StatementFromFuture,
    #[msg("On mainnet at least two attesters must sign each statement")]
    MainnetThresholdTooLow,
    #[msg("A new attester or a lower threshold is proposed first, and takes effect only after the claim window")]
    AttesterChangeMustWait,
    #[msg("The attesters changed while this proposal waited: cancel it and propose again")]
    AttesterChangeOutdated,
}
