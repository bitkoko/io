//! LiteSVM, with the types the programs' crates use. LiteSVM is built on Solana 4 crates and the programs on 2 (Anchor
//! 0.32), so a `Pubkey` here is another type there. This wraps the few calls the tests make and converts on the way: an
//! address and an account field by field, a transaction through its serialized bytes, which are what a cluster gets.
use anchor_lang::prelude::{Clock, Pubkey};
use solana_account::Account;
use solana_hash::Hash;
use solana_transaction::Transaction;

pub struct LiteSVM(litesvm::LiteSVM);

/// What a sent transaction did, or why it failed, with the programs' logs.
pub struct Sent {
    pub units: u64,
    pub logs: Vec<String>,
    /// The runtime's error, printed as `InstructionError(0, Custom(6000))`.
    pub error: Option<String>,
}

impl LiteSVM {
    pub fn new() -> Self {
        LiteSVM(litesvm::LiteSVM::new())
    }

    pub fn add_program_from_file(&mut self, program: Pubkey, path: &str) -> Result<(), String> {
        self.0.add_program_from_file(program.to_bytes(), path).map_err(|e| format!("{path}: {e:?}"))
    }

    pub fn minimum_balance_for_rent_exemption(&self, data_len: usize) -> u64 {
        self.0.minimum_balance_for_rent_exemption(data_len)
    }

    pub fn get_account(&self, address: &Pubkey) -> Option<Account> {
        self.0.get_account(&address.to_bytes().into()).map(|a| Account {
            lamports: a.lamports,
            data: a.data,
            owner: Pubkey::new_from_array(a.owner.to_bytes()),
            executable: a.executable,
            rent_epoch: a.rent_epoch,
        })
    }

    pub fn set_account(&mut self, address: Pubkey, a: Account) -> Result<(), String> {
        let account = solana_account_v4::Account {
            lamports: a.lamports,
            data: a.data,
            owner: a.owner.to_bytes().into(),
            executable: a.executable,
            rent_epoch: a.rent_epoch,
        };
        self.0.set_account(address.to_bytes().into(), account).map_err(|e| format!("{address}: {e:?}"))
    }

    pub fn get_balance(&self, address: &Pubkey) -> Option<u64> {
        self.0.get_balance(&address.to_bytes().into())
    }

    pub fn airdrop(&mut self, address: &Pubkey, lamports: u64) -> Result<(), String> {
        self.0.airdrop(&address.to_bytes().into(), lamports).map(|_| ()).map_err(|failed| format!("{:?}", failed.err))
    }

    pub fn clock(&self) -> Clock {
        let clock = self.get_account(&anchor_lang::solana_program::sysvar::clock::ID).expect("the clock sysvar");
        bincode::deserialize(&clock.data).unwrap()
    }

    pub fn set_unix_timestamp(&mut self, seconds: i64) {
        let mut clock: solana_clock_v3::Clock = self.0.get_sysvar();
        clock.unix_timestamp = seconds;
        self.0.set_sysvar(&clock);
    }

    pub fn latest_blockhash(&self) -> Hash {
        Hash::new_from_array(self.0.latest_blockhash().to_bytes())
    }

    pub fn expire_blockhash(&mut self) {
        self.0.expire_blockhash();
    }

    pub fn send_transaction(&mut self, tx: Transaction) -> Sent {
        // The wire format: the signatures after their count (one byte, below 128 of them), then the message.
        let mut wire = vec![tx.signatures.len() as u8];
        tx.signatures.iter().for_each(|signature| wire.extend_from_slice(signature.as_ref()));
        wire.extend_from_slice(&tx.message_data());
        let tx: solana_transaction_v4::Transaction = bincode::deserialize(&wire).unwrap();
        match self.0.send_transaction(tx) {
            Ok(meta) => Sent { units: meta.compute_units_consumed, logs: meta.logs, error: None },
            Err(failed) => Sent { units: failed.meta.compute_units_consumed, logs: failed.meta.logs, error: Some(format!("{:?}", failed.err)) },
        }
    }
}
