//! Spec §2 (trust) and §4.2: only the program's upgrade authority can initialize a deployment, and
//! it names an admin of its own choosing. The Squads signing path is exercised on a local validator
//! by `scripts/localnet-squads-init.sh`.

mod common;
use common::*;

/// A fresh deployment whose upgrade authority is `upgrader`, with a Bin asset and a reward mint
/// that `admin` holds.
fn deployment() -> (LiteSVM, Keypair, Keypair, Pubkey, Pubkey, Pdas) {
    let mut svm = setup();
    let upgrader = funded(&mut svm);
    let admin = funded(&mut svm);
    set_upgrade_authority(&mut svm, Some(&upgrader.pubkey()));
    let bin_asset = create_core_asset(&mut svm, &admin, &admin.pubkey(), "bin");
    let p = Pdas::for_asset(&bin_asset);
    let mint = create_reward_mint(&mut svm, &admin, &p.campaign, MintSpec::good(100));
    (svm, upgrader, admin, bin_asset, mint, p)
}

#[test]
fn only_the_upgrade_authority_initializes_and_it_names_the_admin() {
    let (mut svm, upgrader, admin, bin_asset, mint, p) = deployment();
    let mallory = funded(&mut svm);

    // Being first is not enough any more.
    let by_mallory = init_config_ix(&mallory.pubkey(), &mallory.pubkey(), &mint, &p);
    expect_error(send(&mut svm, &[by_mallory], &[&mallory]), "NotUpgradeAuthority");
    // Nor is the admin-to-be, nor the program's own ID passed with another program's data.
    let by_admin = init_config_ix(&admin.pubkey(), &admin.pubkey(), &mint, &p);
    expect_error(send(&mut svm, &[by_admin], &[&admin]), "NotUpgradeAuthority");
    let mallorys_program = Pubkey::new_unique();
    deploy_upgradeable(&mut svm, &mallorys_program, &program_elf(), Some(&mallory.pubkey()));
    let mut foreign_data = init_config_ix(&mallory.pubkey(), &mallory.pubkey(), &mint, &p);
    foreign_data.accounts[4].pubkey = program_data_address(&mallorys_program);
    expect_error(send(&mut svm, &[foreign_data], &[&mallory]), "NotUpgradeAuthority");
    let mut foreign_program = init_config_ix(&mallory.pubkey(), &mallory.pubkey(), &mint, &p);
    foreign_program.accounts[3].pubkey = mallorys_program;
    foreign_program.accounts[4].pubkey = program_data_address(&mallorys_program);
    expect_error(send(&mut svm, &[foreign_program], &[&mallory]), "InvalidProgramId");
    // A system account dressed as program data: wrong owner.
    let fake = Pubkey::new_unique();
    let mut data = 3u32.to_le_bytes().to_vec();
    data.extend_from_slice(&0u64.to_le_bytes());
    data.push(1);
    data.extend_from_slice(mallory.pubkey().as_ref());
    svm.set_account(fake, solana_account::Account { lamports: 10_000_000, data, owner: anchor_lang::system_program::ID, executable: false, rent_epoch: 0 })
        .unwrap();
    let mut fake_data = init_config_ix(&mallory.pubkey(), &mallory.pubkey(), &mint, &p);
    fake_data.accounts[4].pubkey = fake;
    expect_error(send(&mut svm, &[fake_data], &[&mallory]), "AccountOwnedByWrongProgram");
    assert!(!exists(&svm, &p.config), "nothing was initialized");

    // The upgrade authority must name a real admin.
    let unnamed = init_config_ix(&upgrader.pubkey(), &Pubkey::default(), &mint, &p);
    expect_error(send(&mut svm, &[unnamed], &[&upgrader]), "NotAdmin");

    // The upgrade authority initializes and names the admin (on mainnet, the admin multisig).
    send(&mut svm, &[init_config_ix(&upgrader.pubkey(), &admin.pubkey(), &mint, &p)], &[&upgrader]).unwrap();
    let config: Config = read(&svm, &p.config);
    assert_eq!(config.admin, admin.pubkey());
    assert_eq!(config.reward_mint, mint);
    assert_eq!(config.bin, Pubkey::default());
    assert!(!config.intake_paused);

    // Once only, even for the upgrade authority.
    let again = init_config_ix(&upgrader.pubkey(), &upgrader.pubkey(), &mint, &p);
    expect_error(send(&mut svm, &[again], &[&upgrader]), "already in use");
    assert_eq!(read::<Config>(&svm, &p.config).admin, admin.pubkey());

    // The upgrade authority holds no admin power; the named admin does.
    let pause_by_upgrader = set_pause_ix(&upgrader.pubkey(), &p, true);
    expect_error(send(&mut svm, &[pause_by_upgrader], &[&upgrader]), "NotAdmin");
    let close_after = now(&svm) + DAY;
    let activate_by_upgrader = activate_ix(&upgrader.pubkey(), &bin_asset, &mint, &p, 100, close_after);
    expect_error(send(&mut svm, &[activate_by_upgrader], &[&upgrader]), "NotAdmin");
    send(&mut svm, &[activate_ix(&admin.pubkey(), &bin_asset, &mint, &p, 100, close_after)], &[&admin]).unwrap();
    send(&mut svm, &[set_pause_ix(&admin.pubkey(), &p, true)], &[&admin]).unwrap();
    assert!(read::<Config>(&svm, &p.config).intake_paused);
}

#[test]
fn an_immutable_program_cannot_be_initialized() {
    let (mut svm, upgrader, admin, _, mint, p) = deployment();
    set_upgrade_authority(&mut svm, None);
    for signer in [&upgrader, &admin] {
        let ix = init_config_ix(&signer.pubkey(), &admin.pubkey(), &mint, &p);
        expect_error(send(&mut svm, &[ix], &[signer]), "NotUpgradeAuthority");
    }
    assert!(!exists(&svm, &p.config));
}
