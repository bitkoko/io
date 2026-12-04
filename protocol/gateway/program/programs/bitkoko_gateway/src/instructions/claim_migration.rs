use std::fmt::Write;

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;
use anchor_lang::system_program::{self, Transfer};
use mpl_core::instructions::CreateV2InstructionArgs;
use mpl_core::types::{AddBlocker, Attribute, Attributes, DataState, ImmutableMetadata, Plugin, PluginAuthority, PluginAuthorityPair};

use crate::collection::require_mintable;
use crate::encoding::{
    eip55, hex, metadata_leaf_hash, retirement_address, u256_decimal, verify_merkle_proof, BalanceStatement, SourceToken,
    PURPOSE_MIGRATE, STANDARD_ERC721,
};
use crate::error::GatewayError;
use crate::events::Migrated;
use crate::state::{Config, MetadataSet, MigrationLedger, RecordedStatement, Route, SourceKind};
use crate::{MAX_COPIES_PER_CLAIM, MAX_NAME_LEN, MAX_PROOF_LEN, MAX_STATEMENT_AGE, MAX_URI_LEN, SEED_PREFIX};

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct ClaimArgs {
    /// Copies to mint now, 1 to 10. The rest stay claimable for the same recipient.
    pub count: u8,
    /// The approved metadata (§6) and its proof against metadata set `set_index`.
    pub name: String,
    pub uri: String,
    pub content_sha256: [u8; 32],
    pub set_index: u32,
    pub proof: Vec<[u8; 32]>,
}

/// §5: mints successors for a retirement that a threshold of attesters proved, in a statement recorded with
/// `record_statement`. Anyone can submit it; the successors always go to the recipient the retirement address
/// commits to. The successor accounts follow in `remaining_accounts`: one per copy, at
/// `[SEED_PREFIX, "successor", retirement address, copy number]`.
#[derive(Accounts)]
#[instruction(args: ClaimArgs)]
pub struct ClaimMigration<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [SEED_PREFIX, b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_PREFIX, b"route", collection.key().as_ref()], bump = route.bump, has_one = collection)]
    pub route: Box<Account<'info, Route>>,
    #[account(seeds = [SEED_PREFIX, b"metadata-set", route.key().as_ref(), &args.set_index.to_le_bytes()], bump = metadata_set.bump)]
    pub metadata_set: Box<Account<'info, MetadataSet>>,
    #[account(seeds = [SEED_PREFIX, b"statement", statement.digest.as_ref(), &statement.attester_epoch.to_le_bytes()], bump = statement.bump)]
    pub statement: Box<Account<'info, RecordedStatement>>,
    /// The migration registered with `reserve_migration` before the retirement: a claim needs one.
    #[account(mut, seeds = [SEED_PREFIX, b"ledger", statement.holder.as_ref()], bump = ledger.bump)]
    pub ledger: Box<Account<'info, MigrationLedger>>,
    /// CHECK: any wallet. The retirement address commits to it, and the successors go only to it.
    pub recipient: UncheckedAccount<'info>,
    /// CHECK: the route's collection (has_one above); Core checks the rest when minting.
    #[account(mut)]
    pub collection: UncheckedAccount<'info>,
    /// CHECK: Metaplex Core.
    #[account(address = mpl_core::ID)]
    pub core_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// How many copies one token can ever have here (§5): ERC-721 one; an ERC-1155 source its reviewed limit; a
/// creator-encoded ID its own maximum supply, and only for the route's creator.
pub(crate) fn copy_limit(route: &Route, token_id: &[u8; 32]) -> Result<u64> {
    match route.kind {
        SourceKind::Erc721 => Ok(1),
        SourceKind::Erc1155 { copies_per_token } => Ok(copies_per_token),
        SourceKind::CreatorEncoded1155 => {
            require!(token_id[..20] == route.creator, GatewayError::WrongCreator);
            let mut supply = [0u8; 8];
            supply[3..].copy_from_slice(&token_id[27..]);
            let max = u64::from_be_bytes(supply);
            require!(max >= 1, GatewayError::NoCopiesAllowed);
            Ok(max)
        }
    }
}

/// §5: the provenance every successor carries, locked with authority None.
fn provenance(statement: &BalanceStatement, content_sha256: &[u8; 32]) -> Vec<Attribute> {
    let source = &statement.source;
    let standard = if source.standard == STANDARD_ERC721 { "ERC-721" } else { "ERC-1155" };
    [
        ("bitkoko.spec", "gateway-v1".to_string()),
        ("bitkoko.source_chain", source.chain_id.to_string()),
        ("bitkoko.source_contract", eip55(&source.contract)),
        ("bitkoko.source_standard", standard.to_string()),
        ("bitkoko.source_token_id", u256_decimal(&source.token_id)),
        ("bitkoko.retirement_address", eip55(&statement.holder)),
        ("bitkoko.statement_block", statement.block_number.to_string()),
        ("bitkoko.statement_block_hash", format!("0x{}", hex(&statement.block_hash))),
        ("bitkoko.metadata_sha256", hex(content_sha256)),
    ]
    .into_iter()
    .map(|(key, value)| Attribute { key: key.to_string(), value })
    .collect()
}

fn locked(plugin: Plugin) -> PluginAuthorityPair {
    PluginAuthorityPair { plugin, authority: Some(PluginAuthority::None) }
}

/// Moves lamports someone sent to a successor's address before it exists, so Core can create it there: Core's create
/// refuses an address that holds any, and anyone can compute these addresses from the retirement address. Without this
/// a stranger could block a retired original's successor for good. Only the system program can own such an address.
fn sweep<'info>(asset: &AccountInfo<'info>, to: &AccountInfo<'info>, system: &AccountInfo<'info>, seeds: &[&[u8]]) -> Result<()> {
    let lamports = asset.lamports();
    if lamports == 0 {
        return Ok(());
    }
    require!(asset.owner == &system_program::ID && asset.data_is_empty(), GatewayError::WrongSuccessorAccount);
    system_program::transfer(CpiContext::new_with_signer(system.clone(), Transfer { from: asset.clone(), to: to.clone() }, &[seeds]), lamports)
}

pub fn handler<'info>(ctx: Context<'_, '_, 'info, 'info, ClaimMigration<'info>>, args: ClaimArgs) -> Result<()> {
    let route = &ctx.accounts.route;
    let config = &ctx.accounts.config;
    require!(!route.paused, GatewayError::RoutePaused);
    require!((1..=MAX_COPIES_PER_CLAIM).contains(&args.count), GatewayError::BadCount);
    require!(
        args.name.len() <= MAX_NAME_LEN && args.uri.len() <= MAX_URI_LEN && args.proof.len() <= MAX_PROOF_LEN,
        GatewayError::TooLong
    );

    let route_key = route.key();
    let recipient = ctx.accounts.recipient.key();
    let recorded = &ctx.accounts.statement;
    require!(recorded.attester_epoch == config.attester_epoch, GatewayError::StaleStatement);
    // A statement does not outlive its time: once the original was moved out again, the attesters sign nothing new about
    // it and what they signed before expires (Grok's audit of 14fd3f1, M-1). The time is inside what they signed, so
    // recording the statement again, under this attester set or a later one, does not renew it.
    let now = Clock::get()?.unix_timestamp;
    require!(now - recorded.block_time(now)? <= MAX_STATEMENT_AGE, GatewayError::StatementExpired);
    require!(
        recorded.chain_id == route.chain_id && recorded.contract == route.contract && recorded.standard == route.kind.standard(),
        GatewayError::WrongSource
    );
    let source = SourceToken { chain_id: route.chain_id, contract: route.contract, standard: route.kind.standard(), token_id: recorded.token_id };
    let limit = copy_limit(route, &recorded.token_id)?;

    // §4, the statement is about this claim: its holder is the address the Gateway recomputes from its own Config
    // (cluster, program), this route, this recipient and this token. A retirement made for another deployment,
    // route, recipient or token is a different address.
    let expected = retirement_address(&config.genesis_hash, &crate::ID.to_bytes(), PURPOSE_MIGRATE, &route_key.to_bytes(), &recipient.to_bytes(), &source);
    require!(expected == recorded.holder, GatewayError::WrongRetirementAddress);
    let statement = BalanceStatement {
        source,
        holder: recorded.holder,
        quantity: recorded.quantity,
        block_number: recorded.block_number,
        block_hash: recorded.block_hash,
        block_timestamp: recorded.block_timestamp,
        next_block_timestamp: recorded.next_block_timestamp,
    };

    // The migration was registered for this route, recipient and token, and is not settled.
    let registered = &ctx.accounts.ledger;
    require!(
        registered.route == route_key && registered.recipient == recipient && registered.token_id == recorded.token_id,
        GatewayError::WrongReservation
    );
    require!(!registered.settled, GatewayError::AlreadySettled);

    // §6: the metadata is one the route approved for this token.
    let leaf = metadata_leaf_hash(&route_key.to_bytes(), &source, &args.name, &args.uri, &args.content_sha256);
    require!(verify_merkle_proof(&leaf, &args.proof, &ctx.accounts.metadata_set.root), GatewayError::MetadataNotApproved);

    let collection = ctx.accounts.collection.to_account_info();
    require_mintable(&collection, &route_key)?;

    // §5 step 2: never more than proven, never more than the token allows, counted across every claim.
    let claimed = ctx.accounts.ledger.claimed;
    let total = claimed.checked_add(args.count as u64).ok_or(error!(GatewayError::OverClaim))?;
    require!(total <= statement.quantity.min(limit), GatewayError::OverClaim);

    // Core's CreateV2, built once and reused for every copy: only the asset and the copy attribute change. Ten
    // copies built separately would not fit in the program's 32 KiB heap, which never frees.
    let mut attribute_list = provenance(&statement, &args.content_sha256);
    attribute_list.push(Attribute { key: "bitkoko.copy".to_string(), value: String::with_capacity(48) });
    let mut create = CreateV2InstructionArgs {
        data_state: DataState::AccountState,
        name: args.name,
        uri: args.uri,
        plugins: Some(vec![
            locked(Plugin::Attributes(Attributes { attribute_list })),
            locked(Plugin::ImmutableMetadata(ImmutableMetadata {})),
            locked(Plugin::AddBlocker(AddBlocker {})),
        ]),
        external_plugin_adapters: None,
    };
    let accounts = &ctx.accounts;
    let collection_key = collection.key();
    let route_info = accounts.route.to_account_info();
    let payer = accounts.payer.to_account_info();
    let owner = accounts.recipient.to_account_info();
    let system = accounts.system_program.to_account_info();
    let core = accounts.core_program.to_account_info();
    let mut ix = Instruction {
        program_id: mpl_core::ID,
        accounts: vec![
            AccountMeta::new(Pubkey::default(), true), // the asset, set per copy
            AccountMeta::new(collection_key, false),
            AccountMeta::new_readonly(route_info.key(), true),
            AccountMeta::new(payer.key(), true),
            AccountMeta::new_readonly(owner.key(), false),
            AccountMeta::new_readonly(mpl_core::ID, false), // no update authority: the collection's (the route) is
            AccountMeta::new_readonly(system.key(), false),
            AccountMeta::new_readonly(mpl_core::ID, false), // no log wrapper
        ],
        data: Vec::with_capacity(1024),
    };
    let route_seeds: &[&[u8]] = &[SEED_PREFIX, b"route", collection_key.as_ref(), &[accounts.route.bump]];

    for i in 0..args.count as u64 {
        let copy = claimed + 1 + i;
        let copy_bytes = copy.to_le_bytes();
        let (address, bump) = Pubkey::find_program_address(&[SEED_PREFIX, b"successor", &statement.holder, &copy_bytes], &crate::ID);
        let asset = ctx.remaining_accounts.get(i as usize).ok_or(error!(GatewayError::WrongSuccessorAccount))?;
        require_keys_eq!(asset.key(), address, GatewayError::WrongSuccessorAccount);
        let asset_seeds: &[&[u8]] = &[SEED_PREFIX, b"successor", &statement.holder, &copy_bytes, &[bump]];

        sweep(asset, &payer, &system, asset_seeds)?;

        if let Some(Plugin::Attributes(a)) = create.plugins.as_mut().and_then(|p| p.first_mut()).map(|p| &mut p.plugin) {
            if let Some(last) = a.attribute_list.last_mut() {
                last.value.clear();
                write!(last.value, "{} of {}", copy, limit).map_err(|_| error!(GatewayError::TooLong))?;
            }
        }
        ix.accounts[0].pubkey = address;
        ix.data.clear();
        ix.data.push(20); // CreateV2's discriminator
        create.serialize(&mut ix.data)?;
        invoke_signed(
            &ix,
            &[core.clone(), asset.clone(), collection.clone(), route_info.clone(), payer.clone(), owner.clone(), system.clone()],
            &[route_seeds, asset_seeds],
        )?;
    }

    let ledger = &mut ctx.accounts.ledger;
    ledger.claimed = total;
    // Everything the token allows is claimed: nothing more can come, so the migration is settled.
    if total == limit {
        ledger.settled = true;
        let route = &mut ctx.accounts.route;
        route.pending = route.pending.checked_sub(1).ok_or(error!(GatewayError::AlreadySettled))?;
    }
    emit!(Migrated {
        route: route_key,
        retirement_address: statement.holder,
        recipient,
        token_id: statement.source.token_id,
        first_copy: claimed + 1,
        count: args.count,
        block_number: statement.block_number,
        block_hash: statement.block_hash,
    });
    Ok(())
}
