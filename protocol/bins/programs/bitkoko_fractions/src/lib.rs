//! Bitkoko fraction keeper (docs/FRACTION-KEEPER.md, PROTOCOL-PLAN §19.3).
//!
//! Turns a Bin's redemption tokens into n "share" NFTs and back, through Metaplex's MPL-Hybrid: k tokens swap for one
//! share in its escrow, and the share swaps back for k. The swaps are MPL-Hybrid's own `capture_v1` and `release_v1`,
//! called by holders directly; this program only sets the escrow up and mints the shares into it.
//!
//! MPL-Hybrid gives the escrow's authority two powers no person may hold over holders' redemption tokens: repricing
//! (`update_escrow_v1`, while it is the collection's update authority) and taking whatever the escrow holds
//! (`migrate_tokens_v1`, `migrate_nft_v1`). Here that authority is this program's PDA, and no instruction of this
//! program ever signs anything but creating the collection, the escrow, and shares 1 to n. So the escrow's terms
//! never change, and its tokens leave only by release, k for each share returned.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;
use anchor_lang::system_program::{self, Transfer};
use anchor_spl::associated_token::{get_associated_token_address, AssociatedToken};
use anchor_spl::token::{Mint, Token};
use bitkoko_bins::state::{Bin, BinStatus, Config};
use mpl_core::instructions::{CreateCollectionV1CpiBuilder, CreateV1CpiBuilder};
use mpl_core::types::{Attribute, Attributes, Plugin, PluginAuthority, PluginAuthorityPair};

declare_id!("BmP7Lh49c3EQE41A3nDgvbrUXEV4ZT8zTCygVn6T8sSi");

/// Every PDA seed list of this program starts with this prefix.
pub const SEED_PREFIX: &[u8] = b"fractions-v1";
pub const MPL_HYBRID: Pubkey = pubkey!("MPL4o4wMzndgh8T1NVDxELQCj5UQfYTYEkabX3wNKtb");
/// n is at most this: reassembling 100 shares already costs 0.5 SOL in MPL-Hybrid fees (§19.3).
pub const MAX_FRACTIONS: u16 = 100;
pub const MAX_NAME_LEN: usize = 32;
pub const MAX_URI_LEN: usize = 200;
/// MPL-Hybrid's `Path::NoRerollMetadata`: a share keeps its name and URI as it moves.
pub const PATH_NO_REROLL: u16 = 1;
/// MPL-Hybrid's Anchor discriminator for `init_escrow_v1`: the first 8 bytes of sha256("global:init_escrow_v1").
pub const INIT_ESCROW_V1: [u8; 8] = [193, 10, 167, 121, 222, 6, 21, 146];
/// MPL-Hybrid's `BASE_ESCROW_SIZE`; the escrow's name and URI, which it adds, are empty here.
pub const ESCROW_SPACE: usize = 195;
/// An SPL token account.
pub const TOKEN_ACCOUNT_SPACE: usize = 165;

#[program]
pub mod bitkoko_fractions {
    use super::*;

    /// Signed by the Bins deployment's admin, once per Bin: creates the share collection and an MPL-Hybrid escrow that
    /// swaps `tokens_per_fraction` (k) of the Bin's tokens for one of `fractions` (n) shares and back, with no fees.
    pub fn setup(
        ctx: Context<Setup>,
        tokens_per_fraction: u64,
        fractions: u16,
        name: String,
        collection_uri: String,
        uri: String,
    ) -> Result<()> {
        require!(tokens_per_fraction > 0 && fractions > 0 && fractions <= MAX_FRACTIONS, KeeperError::BadTerms);
        let needed = (fractions as u64).checked_mul(tokens_per_fraction).ok_or(KeeperError::BadTerms)?;
        require!(needed <= ctx.accounts.bin.cost, KeeperError::MoreThanTheBin);
        require!(!name.is_empty() && name.len() <= MAX_NAME_LEN, KeeperError::BadMetadata);
        for u in [&collection_uri, &uri] {
            require!(!u.is_empty() && u.len() <= MAX_URI_LEN, KeeperError::BadMetadata);
        }

        let a = &ctx.accounts;
        let bin = a.bin.key();
        let authority_seeds: &[&[u8]] = &[SEED_PREFIX, b"authority", bin.as_ref(), &[ctx.bumps.authority]];
        let collection_seeds: &[&[u8]] = &[SEED_PREFIX, b"collection", bin.as_ref(), &[ctx.bumps.collection]];
        let admin = a.admin.to_account_info();
        let system = a.system_program.to_account_info();
        let authority = a.authority.to_account_info();

        // The collection, at the keeper's address, with the keeper's PDA as its update authority.
        sweep(&a.collection.to_account_info(), &admin, &system, collection_seeds)?;
        CreateCollectionV1CpiBuilder::new(&a.mpl_core_program.to_account_info())
            .collection(&a.collection.to_account_info())
            .update_authority(Some(&authority))
            .payer(&admin)
            .system_program(&system)
            .name(format!("{name} shares"))
            .uri(collection_uri)
            .invoke_signed(&[collection_seeds])?;

        // The PDA pays MPL-Hybrid for the escrow and its fee token account, and stays rent-exempt with no data.
        let rent = Rent::get()?;
        let budget = rent.minimum_balance(ESCROW_SPACE) + rent.minimum_balance(TOKEN_ACCOUNT_SPACE) + rent.minimum_balance(0);
        let held = authority.lamports();
        if budget > held {
            system_program::transfer(
                CpiContext::new(system.clone(), Transfer { from: admin.clone(), to: authority.clone() }),
                budget - held,
            )?;
        }

        // The escrow: authority, collection authority and fee location all the keeper's PDA; amount k; no fees.
        let mut data = INIT_ESCROW_V1.to_vec();
        InitEscrowV1Args {
            name: String::new(),
            uri: String::new(),
            max: fractions as u64,
            min: 0,
            amount: tokens_per_fraction,
            fee_amount: 0,
            sol_fee_amount: 0,
            path: PATH_NO_REROLL,
        }
        .serialize(&mut data)?;
        let ix = Instruction {
            program_id: MPL_HYBRID,
            accounts: vec![
                AccountMeta::new(a.escrow.key(), false),
                AccountMeta::new(authority.key(), true),
                AccountMeta::new_readonly(a.collection.key(), false),
                AccountMeta::new_readonly(a.mint.key(), false),
                AccountMeta::new_readonly(authority.key(), false),
                AccountMeta::new(a.fee_token_account.key(), false),
                AccountMeta::new_readonly(system_program::ID, false),
                AccountMeta::new_readonly(anchor_spl::token::ID, false),
                AccountMeta::new_readonly(anchor_spl::associated_token::ID, false),
            ],
            data,
        };
        invoke_signed(
            &ix,
            &[
                a.escrow.to_account_info(),
                authority.clone(),
                a.collection.to_account_info(),
                a.mint.to_account_info(),
                a.fee_token_account.to_account_info(),
                system.clone(),
                a.token_program.to_account_info(),
                a.associated_token_program.to_account_info(),
                a.mpl_hybrid_program.to_account_info(),
            ],
            &[authority_seeds],
        )?;

        let state = &mut ctx.accounts.fractions;
        state.set_inner(Fractions {
            bin,
            mint: ctx.accounts.mint.key(),
            collection: ctx.accounts.collection.key(),
            escrow: ctx.accounts.escrow.key(),
            tokens_per_fraction,
            fractions,
            minted: 0,
            name,
            uri,
            bump: ctx.bumps.fractions,
            authority_bump: ctx.bumps.authority,
        });
        emit!(FractionsSetUp {
            bin,
            collection: state.collection,
            escrow: state.escrow,
            tokens_per_fraction,
            fractions,
        });
        Ok(())
    }

    /// Mints the next `count` shares into the escrow, in order. Anyone may pay for this; nothing mints past n. The
    /// shares' addresses, in order, are the remaining accounts.
    pub fn mint_fractions<'info>(ctx: Context<'_, '_, 'info, 'info, MintFractions<'info>>, count: u8) -> Result<()> {
        let state = &ctx.accounts.fractions;
        let first = state.minted.checked_add(1).ok_or(KeeperError::AllMinted)?;
        let end = state.minted.checked_add(count as u16).ok_or(KeeperError::AllMinted)?;
        require!(count > 0 && end <= state.fractions, KeeperError::AllMinted);
        require!(ctx.remaining_accounts.len() == count as usize, KeeperError::WrongFractionAddress);

        let bin = state.bin;
        let authority_seeds: &[&[u8]] = &[SEED_PREFIX, b"authority", bin.as_ref(), &[state.authority_bump]];
        let payer = ctx.accounts.payer.to_account_info();
        let system = ctx.accounts.system_program.to_account_info();
        let core = ctx.accounts.mpl_core_program.to_account_info();
        for (i, share) in ctx.remaining_accounts.iter().enumerate() {
            let number = first + i as u16;
            let number_bytes = number.to_le_bytes();
            let (address, bump) = Pubkey::find_program_address(&[SEED_PREFIX, b"fraction", bin.as_ref(), &number_bytes], &ID);
            require_keys_eq!(share.key(), address, KeeperError::WrongFractionAddress);
            let share_seeds: &[&[u8]] = &[SEED_PREFIX, b"fraction", bin.as_ref(), &number_bytes, &[bump]];
            sweep(share, &payer, &system, share_seeds)?;
            CreateV1CpiBuilder::new(&core)
                .asset(share)
                .collection(Some(&ctx.accounts.collection.to_account_info()))
                .authority(Some(&ctx.accounts.authority.to_account_info()))
                .payer(&payer)
                .owner(Some(&ctx.accounts.escrow.to_account_info()))
                .system_program(&system)
                .name(format!("{} share {} of {}", state.name, number, state.fractions))
                .uri(state.uri.clone())
                .plugins(vec![PluginAuthorityPair {
                    plugin: Plugin::Attributes(Attributes {
                        attribute_list: vec![
                            Attribute { key: "Bin".to_string(), value: bin.to_string() },
                            Attribute { key: "Share".to_string(), value: number.to_string() },
                            Attribute { key: "Shares".to_string(), value: state.fractions.to_string() },
                            Attribute { key: "Tokens".to_string(), value: state.tokens_per_fraction.to_string() },
                        ],
                    }),
                    // Locked: nobody can change or remove them.
                    authority: Some(PluginAuthority::None),
                }])
                .invoke_signed(&[share_seeds, authority_seeds])?;
        }
        ctx.accounts.fractions.minted = end;
        Ok(())
    }
}

/// Moves lamports someone sent to an address of this program before its account exists, so the account can be
/// created there: a gift to a future address must not block it.
fn sweep<'info>(account: &AccountInfo<'info>, to: &AccountInfo<'info>, system: &AccountInfo<'info>, seeds: &[&[u8]]) -> Result<()> {
    let lamports = account.lamports();
    if lamports == 0 {
        return Ok(());
    }
    require!(account.owner == &system_program::ID && account.data_is_empty(), KeeperError::AddressInUse);
    system_program::transfer(
        CpiContext::new_with_signer(system.clone(), Transfer { from: account.clone(), to: to.clone() }, &[seeds]),
        lamports,
    )
}

/// MPL-Hybrid's `InitEscrowV1Ix`.
#[derive(AnchorSerialize)]
struct InitEscrowV1Args {
    name: String,
    uri: String,
    max: u64,
    min: u64,
    amount: u64,
    fee_amount: u64,
    sol_fee_amount: u64,
    path: u16,
}

/// `["fractions-v1","fractions", bin]`. Written by `setup`; afterwards only `minted` changes, by `mint_fractions`.
#[account]
#[derive(InitSpace)]
pub struct Fractions {
    pub bin: Pubkey,
    pub mint: Pubkey,
    /// `["fractions-v1","collection", bin]`.
    pub collection: Pubkey,
    /// MPL-Hybrid's `["escrow", collection]`.
    pub escrow: Pubkey,
    /// k: the tokens one share swaps for, both ways.
    pub tokens_per_fraction: u64,
    /// n: shares 1 to n, at `["fractions-v1","fraction", bin, number as 2 little-endian bytes]`.
    pub fractions: u16,
    pub minted: u16,
    #[max_len(32)]
    pub name: String,
    #[max_len(200)]
    pub uri: String,
    pub bump: u8,
    /// Of `["fractions-v1","authority", bin]`: the collection's update authority, the escrow's authority and its fee
    /// location. A system account with no data, which signs only in this program's two instructions.
    pub authority_bump: u8,
}

#[derive(Accounts)]
pub struct Setup<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        seeds = [bitkoko_bins::SEED_PREFIX, b"config"],
        bump = config.bump,
        seeds::program = bitkoko_bins::ID,
        has_one = admin @ KeeperError::NotBinsAdmin,
    )]
    pub config: Account<'info, Config>,
    #[account(
        constraint = config.bin == bin.key() @ KeeperError::NotTheBin,
        constraint = bin.status == BinStatus::Active @ KeeperError::BinNotActive,
    )]
    pub bin: Account<'info, Bin>,
    #[account(address = config.reward_mint @ KeeperError::NotTheRewardMint)]
    pub mint: Account<'info, Mint>,
    #[account(init, payer = admin, space = 8 + Fractions::INIT_SPACE, seeds = [SEED_PREFIX, b"fractions", bin.key().as_ref()], bump)]
    pub fractions: Account<'info, Fractions>,
    #[account(mut, seeds = [SEED_PREFIX, b"authority", bin.key().as_ref()], bump)]
    pub authority: SystemAccount<'info>,
    /// CHECK: created here by Core, at this address.
    #[account(mut, seeds = [SEED_PREFIX, b"collection", bin.key().as_ref()], bump)]
    pub collection: UncheckedAccount<'info>,
    /// CHECK: MPL-Hybrid's escrow for the collection, created by MPL-Hybrid.
    #[account(mut, seeds = [b"escrow", collection.key().as_ref()], bump, seeds::program = MPL_HYBRID)]
    pub escrow: UncheckedAccount<'info>,
    /// CHECK: the authority's token account for the mint, created by MPL-Hybrid as the escrow's fee account (fees are 0).
    #[account(mut, address = get_associated_token_address(&authority.key(), &mint.key()))]
    pub fee_token_account: UncheckedAccount<'info>,
    /// CHECK: Metaplex Core.
    #[account(address = mpl_core::ID)]
    pub mpl_core_program: UncheckedAccount<'info>,
    /// CHECK: MPL-Hybrid.
    #[account(address = MPL_HYBRID)]
    pub mpl_hybrid_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
}

#[derive(Accounts)]
pub struct MintFractions<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [SEED_PREFIX, b"fractions", fractions.bin.as_ref()], bump = fractions.bump)]
    pub fractions: Account<'info, Fractions>,
    #[account(seeds = [SEED_PREFIX, b"authority", fractions.bin.as_ref()], bump = fractions.authority_bump)]
    pub authority: SystemAccount<'info>,
    /// CHECK: the share collection.
    #[account(mut, address = fractions.collection)]
    pub collection: UncheckedAccount<'info>,
    /// CHECK: the escrow, which owns each new share.
    #[account(address = fractions.escrow)]
    pub escrow: UncheckedAccount<'info>,
    /// CHECK: Metaplex Core.
    #[account(address = mpl_core::ID)]
    pub mpl_core_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[event]
pub struct FractionsSetUp {
    pub bin: Pubkey,
    pub collection: Pubkey,
    pub escrow: Pubkey,
    pub tokens_per_fraction: u64,
    pub fractions: u16,
}

#[error_code]
pub enum KeeperError {
    #[msg("Only the Bins deployment's admin sets up a Bin's shares")]
    NotBinsAdmin,
    #[msg("The Bin is not this Bins deployment's")]
    NotTheBin,
    #[msg("The Bin has been redeemed or returned")]
    BinNotActive,
    #[msg("The token is not the Bin's redemption token")]
    NotTheRewardMint,
    #[msg("Shares are 1 to 100, each for at least one token")]
    BadTerms,
    #[msg("The shares would need more tokens than the Bin has")]
    MoreThanTheBin,
    #[msg("A name is 1 to 32 bytes, a URI 1 to 200")]
    BadMetadata,
    #[msg("Every share is minted, or the count is 0")]
    AllMinted,
    #[msg("Not the next share's address")]
    WrongFractionAddress,
    #[msg("An account already exists at a keeper address")]
    AddressInUse,
}

#[cfg(test)]
mod tests {
    #[test]
    fn init_escrow_discriminator_is_anchors() {
        let hash = solana_sha256_hasher::hashv(&[b"global:init_escrow_v1"]);
        assert_eq!(&hash.to_bytes()[..8], &super::INIT_ESCROW_V1);
    }
}
