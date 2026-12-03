//! Spec §4.1 open item: every Core asset has an asset signer, a PDA of Metaplex Core
//! (`["mpl-core-execute", asset]`) that can own SOL and token accounts, and only the asset's owner
//! can move them, through Core's `ExecuteV1`. Run against the real Metaplex Core program.

mod common;
use anchor_lang::solana_program::instruction::AccountMeta;
use common::*;
use mpl_core::accounts::AssetSigner;
use mpl_core::instructions::ExecuteV1Builder;
use solana_system_interface::instruction as system_instruction;

const SOL_IN_SIGNER: u64 = 50_000_000; // 0.05 SOL
const TOKENS_IN_SIGNER: u64 = 100;

/// An instruction for `program` that the asset signer signs, wrapped in Core's `ExecuteV1` and
/// authorized by the asset's owner.
fn execute(owner: &Pubkey, asset: &Pubkey, inner: Instruction) -> Instruction {
    let signer = AssetSigner::find_pda(asset).0;
    let mut builder = ExecuteV1Builder::new();
    builder
        .asset(*asset)
        .asset_signer(signer)
        .payer(*owner, true)
        .authority(Some(*owner))
        .program_id(inner.program_id)
        .instruction_data(inner.data);
    for meta in inner.accounts {
        // The asset signer signs through Core, not in the transaction.
        builder.add_remaining_account(AccountMeta {
            pubkey: meta.pubkey,
            is_signer: meta.is_signer && meta.pubkey != signer,
            is_writable: meta.is_writable,
        });
    }
    builder.instruction()
}

/// Gives `asset`'s signer 0.05 SOL and 100 units of a fresh junk token. Returns the token's mint.
fn fill_signer(pilot: &mut Pilot, funder: &Keypair, asset: &Pubkey) -> Pubkey {
    let signer = AssetSigner::find_pda(asset).0;
    send(&mut pilot.svm, &[system_instruction::transfer(&funder.pubkey(), &signer, SOL_IN_SIGNER)], &[funder]).unwrap();
    let admin = pilot.admin.insecure_clone();
    create_junk_tokens(&mut pilot.svm, &admin, &signer, 0, TOKENS_IN_SIGNER, false)
}

fn lamports(svm: &LiteSVM, address: &Pubkey) -> u64 {
    svm.get_account(address).map_or(0, |a| a.lamports)
}

fn token_balance(svm: &LiteSVM, owner: &Pubkey, mint: &Pubkey) -> Option<u64> {
    let ata = get_associated_token_address(owner, mint);
    exists(svm, &ata).then(|| read::<TokenAccount>(svm, &ata).amount)
}

/// v0.1 behaviour: Bins neither checks nor moves what the asset signer holds. Retiring the asset
/// leaves the signer's SOL and tokens where they are, and with the asset burned, `ExecuteV1` can
/// no longer move them: they are stranded for good.
#[test]
fn retiring_a_core_asset_strands_what_its_signer_holds() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let admin = pilot.admin.insecure_clone();
    let asset = create_core_asset(&mut pilot.svm, &admin, &alice.pubkey(), "junk-with-wallet");
    let signer = AssetSigner::find_pda(&asset).0;
    let junk = fill_signer(&mut pilot, &alice, &asset);

    // Before the burn the owner can move them: 0.01 SOL out through ExecuteV1.
    let out = execute(&alice.pubkey(), &asset, system_instruction::transfer(&signer, &alice.pubkey(), 10_000_000));
    send(&mut pilot.svm, &[out], &[&alice]).unwrap();
    assert_eq!(lamports(&pilot.svm, &signer), SOL_IN_SIGNER - 10_000_000);

    pilot.permit(&asset, &alice.pubkey(), 5).unwrap();
    pilot.retire(&alice, &asset).unwrap();
    assert_eq!(pilot.balance(&alice.pubkey()), 5);

    // Still there after the burn...
    assert_eq!(lamports(&pilot.svm, &signer), SOL_IN_SIGNER - 10_000_000);
    assert_eq!(token_balance(&pilot.svm, &signer, &junk), Some(TOKENS_IN_SIGNER));
    // ...and out of reach: Core refuses to execute for a burned asset.
    let out = execute(&alice.pubkey(), &asset, system_instruction::transfer(&signer, &alice.pubkey(), 1_000_000));
    let refused = send(&mut pilot.svm, &[out], &[&alice]).unwrap_err();
    println!("ExecuteV1 after the burn: {}", refused.lines().find(|l| l.contains("failed")).unwrap_or(&refused));
    assert_eq!(lamports(&pilot.svm, &signer), SOL_IN_SIGNER - 10_000_000);
}

/// The remedy that needs no program change: the owner moves the signer's SOL and tokens out with
/// `ExecuteV1` in the same transaction, just before the intake. Nothing is stranded, and if the
/// intake fails the moves roll back with it.
#[test]
fn the_owner_can_empty_the_signer_in_the_intake_transaction() {
    let mut pilot = Pilot::activated(100);
    let alice = pilot.user();
    let admin = pilot.admin.insecure_clone();
    let asset = create_core_asset(&mut pilot.svm, &admin, &alice.pubkey(), "junk-with-wallet");
    let signer = AssetSigner::find_pda(&asset).0;
    let junk = fill_signer(&mut pilot, &alice, &asset);
    pilot.permit(&asset, &alice.pubkey(), 5).unwrap();

    let signer_tokens = get_associated_token_address(&signer, &junk);
    let alice_tokens = get_associated_token_address(&alice.pubkey(), &junk);
    let sweep_and_retire = [
        spl_associated_token_account::instruction::create_associated_token_account_idempotent(
            &alice.pubkey(),
            &alice.pubkey(),
            &junk,
            &spl_token::ID,
        ),
        execute(
            &alice.pubkey(),
            &asset,
            spl_token::instruction::transfer(&spl_token::ID, &signer_tokens, &alice_tokens, &signer, &[], TOKENS_IN_SIGNER).unwrap(),
        ),
        execute(&alice.pubkey(), &asset, system_instruction::transfer(&signer, &alice.pubkey(), SOL_IN_SIGNER)),
        retire_ix(&alice.pubkey(), &pilot.p, &asset, &pilot.mint),
    ];

    // If the intake fails (here: paused), the moves roll back too.
    pilot.set_pause(true).unwrap();
    expect_error(send(&mut pilot.svm, &sweep_and_retire, &[&alice]), "IntakePaused");
    assert_eq!(lamports(&pilot.svm, &signer), SOL_IN_SIGNER);
    assert_eq!(token_balance(&pilot.svm, &signer, &junk), Some(TOKENS_IN_SIGNER));
    pilot.set_pause(false).unwrap();

    let sol_before = lamports(&pilot.svm, &alice.pubkey());
    let units = send(&mut pilot.svm, &sweep_and_retire, &[&alice]).unwrap();
    println!("sweep + intake: {units} compute units, {} bytes", tx_size(&pilot.svm, &sweep_and_retire, &[&alice]));
    assert_eq!(lamports(&pilot.svm, &signer), 0, "the signer's SOL moved to alice");
    assert_eq!(token_balance(&pilot.svm, &signer, &junk), Some(0), "the signer's tokens moved to alice");
    assert_eq!(token_balance(&pilot.svm, &alice.pubkey(), &junk), Some(TOKENS_IN_SIGNER));
    assert!(lamports(&pilot.svm, &alice.pubkey()) > sol_before, "alice got the signer's 0.05 SOL back, net of costs");
    assert_eq!(pilot.balance(&alice.pubkey()), 5);
    let receipt: RetirementReceipt = read(&pilot.svm, &receipt_address(&asset));
    assert_eq!(receipt.source_asset, asset);
}
