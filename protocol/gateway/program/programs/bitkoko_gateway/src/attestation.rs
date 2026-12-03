//! §4, the Gateway's check 1: which configured attesters signed a statement's digest.
//!
//! The signatures are ed25519 precompile instructions in the same transaction. The runtime verifies every
//! (key, message, signature) triple such an instruction names before the transaction runs, or rejects the whole
//! transaction. So the Gateway only has to read which keys and messages were verified, and it counts a signature
//! only when all three of its offsets point inside its own precompile instruction (instruction index u16::MAX).
//! An offset into another instruction would let the precompile verify bytes the Gateway is not reading.

use anchor_lang::prelude::*;
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};

use crate::error::GatewayError;

pub const ED25519_PROGRAM_ID: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");
const THIS_INSTRUCTION: u16 = u16::MAX;
const OFFSETS_START: usize = 2;
const OFFSETS_LEN: usize = 14;

fn u16_at(data: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes(data.get(at..at + 2)?.try_into().ok()?))
}

fn slice(data: &[u8], offset: u16, len: usize) -> Option<&[u8]> {
    data.get(offset as usize..(offset as usize).checked_add(len)?)
}

/// Adds to `signers` every key in `attesters`, not yet counted, that one ed25519 instruction's `data` shows signing
/// `digest` with all offsets inside itself. Entries for other messages, keys or instructions are ignored.
pub fn collect_signers(data: &[u8], digest: &[u8; 32], attesters: &[[u8; 32]], signers: &mut Vec<[u8; 32]>) {
    let Some(&count) = data.first() else { return };
    for i in 0..count as usize {
        let at = OFFSETS_START + i * OFFSETS_LEN;
        let (Some(sig_offset), Some(sig_ix), Some(key_offset), Some(key_ix), Some(msg_offset), Some(msg_len), Some(msg_ix)) = (
            u16_at(data, at),
            u16_at(data, at + 2),
            u16_at(data, at + 4),
            u16_at(data, at + 6),
            u16_at(data, at + 8),
            u16_at(data, at + 10),
            u16_at(data, at + 12),
        ) else {
            return;
        };
        if sig_ix != THIS_INSTRUCTION || key_ix != THIS_INSTRUCTION || msg_ix != THIS_INSTRUCTION || msg_len != 32 {
            continue;
        }
        let (Some(_signature), Some(key), Some(message)) = (slice(data, sig_offset, 64), slice(data, key_offset, 32), slice(data, msg_offset, 32)) else {
            continue;
        };
        if message != digest {
            continue;
        }
        let key: [u8; 32] = key.try_into().unwrap_or_default();
        if attesters.contains(&key) && !signers.contains(&key) {
            signers.push(key);
        }
    }
}

/// Requires at least `threshold` distinct configured attesters to have signed `digest` in this transaction.
pub fn require_attested(instructions: &AccountInfo, digest: &[u8; 32], attesters: &[[u8; 32]], threshold: u8) -> Result<()> {
    let current = load_current_index_checked(instructions)? as usize;
    let mut signers = Vec::with_capacity(attesters.len());
    let mut index = 0;
    while let Ok(ix) = load_instruction_at_checked(index, instructions) {
        if index != current && ix.program_id == ED25519_PROGRAM_ID {
            collect_signers(&ix.data, digest, attesters, &mut signers);
        }
        index += 1;
    }
    msg!("{} of {} required attester signatures", signers.len(), threshold);
    require!(signers.len() >= threshold as usize, GatewayError::NotEnoughAttesters);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One precompile instruction with one shared message: the layout `src/migration/gateway-program.ts` builds.
    fn instruction(digest: &[u8; 32], keys: &[[u8; 32]], index: u16) -> Vec<u8> {
        let header = OFFSETS_START + keys.len() * OFFSETS_LEN;
        let msg_offset = header + keys.len() * 96;
        let mut data = vec![keys.len() as u8, 0];
        for i in 0..keys.len() {
            let key_offset = header + i * 96;
            for v in [key_offset + 32, index as usize, key_offset, index as usize, msg_offset, 32, index as usize] {
                data.extend_from_slice(&(v as u16).to_le_bytes());
            }
        }
        for key in keys {
            data.extend_from_slice(key);
            data.extend_from_slice(&[0u8; 64]);
        }
        data.extend_from_slice(digest);
        data
    }

    #[test]
    fn counts_distinct_configured_attesters_signing_this_digest() {
        let attesters = [[1u8; 32], [2u8; 32], [3u8; 32]];
        let digest = [9u8; 32];
        let mut signers = vec![];
        collect_signers(&instruction(&digest, &[[1; 32], [1; 32], [7; 32], [3; 32]], THIS_INSTRUCTION), &digest, &attesters, &mut signers);
        assert_eq!(signers, vec![[1u8; 32], [3u8; 32]]);

        let mut other_digest = vec![];
        collect_signers(&instruction(&[8; 32], &[[1; 32]], THIS_INSTRUCTION), &digest, &attesters, &mut other_digest);
        assert!(other_digest.is_empty());

        // Offsets into another instruction are never counted.
        let mut elsewhere = vec![];
        collect_signers(&instruction(&digest, &[[2; 32]], 0), &digest, &attesters, &mut elsewhere);
        assert!(elsewhere.is_empty());

        // Truncated or out-of-range data counts nothing and does not panic.
        let full = instruction(&digest, &[[2; 32]], THIS_INSTRUCTION);
        for len in 0..full.len() {
            let mut partial = vec![];
            collect_signers(&full[..len], &digest, &attesters, &mut partial);
            assert!(partial.is_empty());
        }
    }
}
