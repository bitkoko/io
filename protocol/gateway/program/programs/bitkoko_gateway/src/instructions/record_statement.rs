use anchor_lang::prelude::*;

use crate::attestation::require_attested;
use crate::encoding::{statement_digest, BalanceStatement, SourceToken};
use crate::error::GatewayError;
use crate::events::StatementRecorded;
use crate::state::{Config, RecordedStatement};
use crate::SEED_PREFIX;

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct StatementArgs {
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
    /// sha256 of the statement (§4): the account's seed. Checked against the fields.
    pub digest: [u8; 32],
}

/// §4: records a statement that a threshold of distinct configured attesters signed. Anyone can submit it; the
/// signatures are ed25519 precompile instructions in this transaction. One record per statement and attester epoch:
/// after the attesters change, the current set can record it again (Codex review G5). The signed digest does not
/// name the epoch, so a signature by a key that stays in the new set counts again; the threshold is always checked
/// against the set configured now. Claims then read the record (§5), which is
/// what lets a claim carry up to 10 copies within Solana's transaction size.
#[derive(Accounts)]
#[instruction(args: StatementArgs)]
pub struct RecordStatement<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [SEED_PREFIX, b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        init,
        payer = payer,
        space = 8 + RecordedStatement::INIT_SPACE,
        seeds = [SEED_PREFIX, b"statement", args.digest.as_ref(), &config.attester_epoch.to_le_bytes()],
        bump
    )]
    pub statement: Account<'info, RecordedStatement>,
    /// CHECK: the instructions sysvar, where the attesters' ed25519 signatures are found.
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<RecordStatement>, args: StatementArgs) -> Result<()> {
    let statement = BalanceStatement {
        source: SourceToken { chain_id: args.chain_id, contract: args.contract, standard: args.standard, token_id: args.token_id },
        holder: args.holder,
        quantity: args.quantity,
        block_number: args.block_number,
        block_hash: args.block_hash,
        block_timestamp: args.block_timestamp,
        next_block_timestamp: args.next_block_timestamp,
    };
    require!(statement_digest(&statement) == args.digest, GatewayError::WrongDigest);
    let config = &ctx.accounts.config;
    require_attested(&ctx.accounts.instructions.to_account_info(), &args.digest, &config.attesters, config.threshold)?;

    let record = &mut ctx.accounts.statement;
    record.digest = args.digest;
    record.chain_id = args.chain_id;
    record.contract = args.contract;
    record.standard = args.standard;
    record.token_id = args.token_id;
    record.holder = args.holder;
    record.quantity = args.quantity;
    record.block_number = args.block_number;
    record.block_hash = args.block_hash;
    record.block_timestamp = args.block_timestamp;
    record.next_block_timestamp = args.next_block_timestamp;
    record.attester_epoch = config.attester_epoch;
    record.bump = ctx.bumps.statement;
    emit!(StatementRecorded {
        statement: record.key(),
        digest: args.digest,
        holder: args.holder,
        quantity: args.quantity,
        block_number: args.block_number,
    });
    Ok(())
}
