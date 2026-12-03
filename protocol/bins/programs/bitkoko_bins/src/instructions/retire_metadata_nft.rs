//! §4.7: intake of a Token Metadata NFT or pNFT (Metaplex `BurnV1`). Same permit, receipt address
//! and payout rules as a Core intake (§4.4), with the NFT's mint as the source.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::sysvar;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};
use mpl_token_metadata::accounts::{MasterEdition, Metadata};
use mpl_token_metadata::instructions::BurnV1CpiBuilder;
// Token Metadata's account-type byte; named apart from Anchor's `Key` trait.
use mpl_token_metadata::types::Key as MetadataKey;

use crate::error::BinsError;
use crate::intake::{self, Intake};
use crate::state::{Bin, Campaign, Config, Permit, RetirementReceipt};
use crate::{METHOD_TOKEN_METADATA_BURN, SEED_PREFIX};

#[derive(Accounts)]
pub struct RetireMetadataNftAndReward<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [SEED_PREFIX, b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"bin", bin.asset.as_ref()],
        bump = bin.bump,
        constraint = bin.key() == config.bin @ BinsError::WrongBin
    )]
    pub bin: Box<Account<'info, Bin>>,
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"campaign", bin.key().as_ref()],
        bump = campaign.bump,
        has_one = reward_mint @ BinsError::BadRewardMint,
        has_one = reserve @ BinsError::ReserveMismatch
    )]
    pub campaign: Box<Account<'info, Campaign>>,
    /// The permit for this NFT: its source is the NFT's mint.
    #[account(
        mut,
        seeds = [SEED_PREFIX, b"permit", campaign.key().as_ref(), nft_mint.key().as_ref(), &permit.revision.to_le_bytes()],
        bump = permit.bump,
        has_one = owner @ BinsError::WrongAssetOwner
    )]
    pub permit: Box<Account<'info, Permit>>,
    #[account(mut)]
    pub nft_mint: Box<Account<'info, Mint>>,
    /// The owner's token account holding the NFT. Token Metadata closes it.
    #[account(
        mut,
        token::mint = nft_mint,
        constraint = nft_token.owner == owner.key() @ BinsError::WrongAssetOwner
    )]
    pub nft_token: Box<Account<'info, TokenAccount>>,
    /// CHECK: checked in the handler as Token Metadata's metadata account for `nft_mint`.
    #[account(mut)]
    pub metadata: UncheckedAccount<'info>,
    /// CHECK: checked in the handler as the master edition of `nft_mint` (not a print edition).
    #[account(mut)]
    pub edition: UncheckedAccount<'info>,
    /// CHECK: pNFTs only. Token Metadata checks its derivation and that it is unlocked.
    #[account(mut)]
    pub token_record: Option<UncheckedAccount<'info>>,
    /// CHECK: only for an NFT in a verified collection. Token Metadata checks it against the
    /// NFT's metadata and decrements a sized collection.
    #[account(mut)]
    pub collection_metadata: Option<UncheckedAccount<'info>>,
    /// Same address rule as a Core receipt: unique per source, so a second intake cannot create it.
    #[account(
        init,
        payer = owner,
        space = 8 + RetirementReceipt::INIT_SPACE,
        seeds = [SEED_PREFIX, b"receipt", nft_mint.key().as_ref()],
        bump
    )]
    pub receipt: Box<Account<'info, RetirementReceipt>>,
    pub reward_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = reward_mint,
        associated_token::authority = owner
    )]
    pub owner_token: Box<Account<'info, TokenAccount>>,
    /// CHECK: pinned to the Token Metadata program ID.
    #[account(address = mpl_token_metadata::ID)]
    pub token_metadata_program: UncheckedAccount<'info>,
    /// CHECK: pinned to the instructions sysvar, which Token Metadata's burn requires.
    #[account(address = sysvar::instructions::ID)]
    pub sysvar_instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<RetireMetadataNftAndReward>) -> Result<()> {
    let clock = Clock::get()?;
    let accounts = &ctx.accounts;

    // §4.4 step 1.
    let reward = accounts.permit.reward;
    intake::require_open(
        &accounts.config,
        &accounts.bin,
        &accounts.campaign,
        accounts.permit.used,
        accounts.permit.revoked,
        accounts.permit.deadline,
        reward,
        clock.unix_timestamp,
    )?;

    // §4.7 profile: a one-of-one Token Metadata NFT with a master edition, held by the signer.
    let mint = accounts.nft_mint.key();
    require_keys_neq!(mint, accounts.reward_mint.key(), BinsError::RewardMintNotRetirable);
    require!(
        accounts.nft_mint.decimals == 0 && accounts.nft_mint.supply == 1,
        BinsError::NotMetadataNft
    );
    require!(accounts.nft_token.amount == 1, BinsError::WrongAssetOwner);
    let metadata_info = accounts.metadata.to_account_info();
    let edition_info = accounts.edition.to_account_info();
    require!(
        is_token_metadata_account(&metadata_info, Metadata::find_pda(&mint).0, &[MetadataKey::MetadataV1])?,
        BinsError::NotMetadataNft
    );
    require!(
        is_token_metadata_account(
            &edition_info,
            MasterEdition::find_pda(&mint).0,
            &[MetadataKey::MasterEditionV2, MetadataKey::MasterEditionV1],
        )?,
        BinsError::NotMetadataNft
    );

    // §4.7 step 3: the owner burns through Token Metadata, which burns the token and closes the
    // token account, the master edition and the metadata (and a pNFT's token record).
    let owner_info = accounts.owner.to_account_info();
    let mint_info = accounts.nft_mint.to_account_info();
    let token_info = accounts.nft_token.to_account_info();
    let token_record_info = accounts.token_record.as_ref().map(|a| a.to_account_info());
    let collection_info = accounts.collection_metadata.as_ref().map(|a| a.to_account_info());
    BurnV1CpiBuilder::new(&accounts.token_metadata_program.to_account_info())
        .authority(&owner_info)
        .collection_metadata(collection_info.as_ref())
        .metadata(&metadata_info)
        .edition(Some(&edition_info))
        .mint(&mint_info)
        .token(&token_info)
        .token_record(token_record_info.as_ref())
        .system_program(&accounts.system_program.to_account_info())
        .sysvar_instructions(&accounts.sysvar_instructions.to_account_info())
        .spl_token_program(&accounts.token_program.to_account_info())
        .amount(1)
        .invoke()?;

    // Confirm from the accounts themselves: no supply left, the master edition (the mint
    // authority) is closed, and the metadata is closed or, if it holds uncollected protocol fees,
    // reset to Token Metadata's `Uninitialized` key.
    let accounts = &mut *ctx.accounts;
    accounts.nft_mint.reload()?;
    require!(accounts.nft_mint.supply == 0, BinsError::BurnNotVerified);
    require!(edition_info.lamports() == 0, BinsError::BurnNotVerified);
    {
        let metadata = metadata_info.try_borrow_data()?;
        require!(
            metadata.first().is_none_or(|k| *k == MetadataKey::Uninitialized as u8),
            BinsError::BurnNotVerified
        );
    }

    // §4.4 steps 4 and 5.
    intake::pay_reward(
        &accounts.token_program.to_account_info(),
        &accounts.reserve,
        &accounts.reward_mint,
        &accounts.owner_token,
        &accounts.campaign,
        accounts.bin.key(),
        reward,
    )?;
    let record = Intake {
        method: METHOD_TOKEN_METADATA_BURN,
        source: mint,
        amount: 1,
        permit: accounts.permit.key(),
        reward,
        terms_hash: accounts.permit.terms_hash,
    };
    let owner = accounts.owner.key();
    accounts.permit.used = true;
    intake::record(
        &mut accounts.bin,
        &mut accounts.campaign,
        &mut accounts.receipt,
        ctx.bumps.receipt,
        owner,
        &record,
        &clock,
    )
}

/// True if `info` is the expected Token Metadata PDA, owned by Token Metadata, and its first
/// byte is one of `keys`.
fn is_token_metadata_account(info: &AccountInfo, expected: Pubkey, keys: &[MetadataKey]) -> Result<bool> {
    if info.key() != expected || *info.owner != mpl_token_metadata::ID {
        return Ok(false);
    }
    let data = info.try_borrow_data()?;
    Ok(data
        .first()
        .is_some_and(|k| keys.iter().any(|key| *key as u8 == *k)))
}
