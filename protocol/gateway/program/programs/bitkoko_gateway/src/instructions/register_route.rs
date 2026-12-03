use anchor_lang::prelude::*;

use crate::collection::read_route_collection;
use crate::encoding::{eip191_digest, recover_eth_signer, route_message, RouteMessage};
use crate::error::GatewayError;
use crate::events::RouteRegistered;
use crate::state::{Config, Route, SourceContract, SourceKind};
use crate::SEED_PREFIX;

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct RegisterRouteArgs {
    /// The Ethereum creator named in the authorization.
    pub creator: [u8; 20],
    /// sha256 of the collection's metadata JSON, as the creator signed it.
    pub collection_metadata_sha256: [u8; 32],
    pub metadata_authority: Pubkey,
    pub nonce: u64,
    /// The creator's EIP-191 signature over the route authorization: r | s | v.
    pub signature: [u8; 65],
}

/// §6 and §8: opens a route into a collection the creator's wallet created in the same transaction, with this
/// route as its update authority.
///
/// The authorization text is rebuilt here from the accounts themselves (the collection's name, URI, update
/// authority and royalties as they are on chain, this cluster, this program, this route), so the creator's
/// signature covers exactly what is registered.
#[derive(Accounts)]
pub struct RegisterRoute<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// The creator's Solana wallet. It signs, so a route cannot be opened for a wallet nobody controls; it alone
    /// can close the route later. The collection's update authority is the route itself (§8).
    pub collection_authority: Signer<'info>,
    /// Required, and must be the admin, for a source whose routes the admin registers.
    pub admin: Option<Signer<'info>>,
    #[account(seeds = [SEED_PREFIX, b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(seeds = [SEED_PREFIX, b"source", &source.chain_id.to_be_bytes(), &source.contract], bump = source.bump)]
    pub source: Account<'info, SourceContract>,
    /// CHECK: read and checked against §8 by `read_route_collection`.
    pub collection: UncheckedAccount<'info>,
    #[account(init, payer = payer, space = 8 + Route::INIT_SPACE, seeds = [SEED_PREFIX, b"route", collection.key().as_ref()], bump)]
    pub route: Account<'info, Route>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<RegisterRoute>, args: RegisterRouteArgs) -> Result<()> {
    let accounts = &ctx.accounts;
    let route_key = accounts.route.key();
    let (chain_id, contract, kind) = (accounts.source.chain_id, accounts.source.contract, accounts.source.kind);
    if kind != SourceKind::CreatorEncoded1155 {
        let admin = accounts.admin.as_ref().ok_or(error!(GatewayError::AdminRequired))?;
        require_keys_eq!(admin.key(), accounts.config.admin, GatewayError::AdminRequired);
    }

    let collection = read_route_collection(&accounts.collection.to_account_info(), &route_key)?;
    let collection_authority = accounts.collection_authority.key();

    let message = route_message(&RouteMessage {
        chain_id,
        contract: &contract,
        creator: &args.creator,
        genesis_hash: &accounts.config.genesis_hash,
        gateway: &crate::ID,
        collection: &accounts.collection.key(),
        collection_authority: &collection_authority,
        collection_name: &collection.name,
        collection_uri: &collection.uri,
        collection_metadata_sha256: &args.collection_metadata_sha256,
        royalties: collection.royalties,
        route: &route_key,
        metadata_authority: &args.metadata_authority,
        nonce: args.nonce,
    })
    .ok_or(error!(GatewayError::LineBreak))?;
    let digest = eip191_digest(&message);
    let signer = recover_eth_signer(&digest, &args.signature).ok_or(error!(GatewayError::BadCreatorSignature))?;
    require!(signer == args.creator, GatewayError::BadCreatorSignature);

    let (royalty_basis_points, royalty_wallet) = collection.royalties.unwrap_or((0, Pubkey::default()));
    let collection_key = ctx.accounts.collection.key();
    let route = &mut ctx.accounts.route;
    route.collection = collection_key;
    route.chain_id = chain_id;
    route.contract = contract;
    route.kind = kind;
    route.creator = args.creator;
    route.collection_authority = collection_authority;
    route.metadata_authority = args.metadata_authority;
    route.royalty_basis_points = royalty_basis_points;
    route.royalty_wallet = royalty_wallet;
    route.collection_metadata_sha256 = args.collection_metadata_sha256;
    route.authorization_digest = digest;
    route.nonce = args.nonce;
    route.metadata_sets = 0;
    route.paused = false;
    route.closed_at = 0;
    route.resumed_at = 0;
    route.pending = 0;
    route.bump = ctx.bumps.route;
    emit!(RouteRegistered { route: route_key, collection: route.collection, creator: args.creator, authorization_digest: digest });
    Ok(())
}
