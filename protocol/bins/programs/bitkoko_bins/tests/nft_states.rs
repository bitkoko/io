//! Spec §4.7 for NFTs in the states real wallets hold them in: delegated (for example listed),
//! locked (for example staked), with a rule set, or on Token-2022. Run against the real Token
//! Metadata and Token Auth Rules programs, with Metaplex's default rule set copied from mainnet.
//! Each case either retires completely or is refused with nothing changed.

mod common;
use anchor_lang::solana_program::sysvar;
use anchor_spl::associated_token::get_associated_token_address_with_program_id;
use anchor_spl::token_2022::spl_token_2022;
use common::*;
use mpl_token_metadata::instructions::{
    CreateV1Builder, DelegateLockedTransferV1Builder, DelegateSaleV1Builder, DelegateStakingV1Builder,
    DelegateStandardV1Builder, DelegateTransferV1Builder, DelegateUtilityV1Builder, LockV1Builder, MintV1Builder,
    RevokeSaleV1Builder, UnlockV1Builder,
};
use mpl_token_metadata::types::{TokenDelegateRole, TokenState};

/// Metaplex's default rule set, named by most pNFTs (five of the eight in `mainnet_nfts.rs`).
const METAPLEX_RULE_SET: &str = "rule-set-metaplex-foundation";

#[derive(Clone, Copy, Debug, PartialEq)]
enum Delegate {
    /// Non-programmable NFTs: an SPL delegate set through Token Metadata.
    Standard,
    Sale,
    Transfer,
    Utility,
    Staking,
    /// May lock the pNFT and then transfer it only to one address fixed at delegation.
    LockedTransfer,
}

/// `owner` names `delegate` as the NFT's delegate of `kind`. `rules` is the pNFT's rule set: Token
/// Metadata then checks the delegation against it through Token Auth Rules.
fn delegate(svm: &mut LiteSVM, owner: &Keypair, nft: &TmNft, kind: Delegate, delegate: &Pubkey, rules: Option<Pubkey>) {
    try_delegate(svm, owner, nft, kind, delegate, rules).unwrap();
}

fn try_delegate(
    svm: &mut LiteSVM,
    owner: &Keypair,
    nft: &TmNft,
    kind: Delegate,
    delegate: &Pubkey,
    rules: Option<Pubkey>,
) -> Result<u64, String> {
    macro_rules! build {
        ($builder:ident $(, $setter:ident($value:expr))*) => {
            $builder::new()
                .delegate(*delegate)
                .metadata(nft.metadata)
                .master_edition(Some(nft.edition))
                .token_record(nft.token_record)
                .mint(nft.mint)
                .token(nft.token)
                .authority(owner.pubkey())
                .payer(owner.pubkey())
                .sysvar_instructions(sysvar::instructions::ID)
                .spl_token_program(Some(spl_token::ID))
                .authorization_rules_program(rules.map(|_| TOKEN_AUTH_RULES))
                .authorization_rules(rules)
                $(.$setter($value))*
                .amount(1)
                .instruction()
        };
    }
    let ix = match kind {
        Delegate::Standard => DelegateStandardV1Builder::new()
            .delegate(*delegate)
            .metadata(nft.metadata)
            .master_edition(Some(nft.edition))
            .mint(nft.mint)
            .token(nft.token)
            .authority(owner.pubkey())
            .payer(owner.pubkey())
            .sysvar_instructions(sysvar::instructions::ID)
            .spl_token_program(Some(spl_token::ID))
            .amount(1)
            .instruction(),
        Delegate::Sale => build!(DelegateSaleV1Builder),
        Delegate::Transfer => build!(DelegateTransferV1Builder),
        Delegate::Utility => build!(DelegateUtilityV1Builder),
        Delegate::Staking => build!(DelegateStakingV1Builder),
        // The delegate itself as the one address it may transfer to, as an escrow would be.
        Delegate::LockedTransfer => build!(DelegateLockedTransferV1Builder, locked_address(*delegate)),
    };
    send(svm, &[ix], &[owner])
}

macro_rules! lock_ix {
    ($builder:ident, $delegate:expr, $nft:expr, $rules:expr) => {
        $builder::new()
            .authority($delegate.pubkey())
            .token_owner(Some($nft.owner))
            .token($nft.token)
            .mint($nft.mint)
            .metadata($nft.metadata)
            .edition(Some($nft.edition))
            .token_record($nft.token_record)
            .payer($delegate.pubkey())
            .sysvar_instructions(sysvar::instructions::ID)
            .spl_token_program(Some(spl_token::ID))
            .authorization_rules_program($rules.map(|_| TOKEN_AUTH_RULES))
            .authorization_rules($rules)
            .instruction()
    };
}

/// A pNFT's token record: its state, delegate role and the rule set revision Token Metadata
/// recorded when it checked the delegation.
fn token_record(svm: &LiteSVM, nft: &TmNft) -> TokenRecord {
    TokenRecord::from_bytes(&svm.get_account(&nft.token_record.unwrap()).unwrap().data).unwrap()
}

/// True while the NFT is untouched: supply 1, held by its owner, metadata and edition live.
fn intact(svm: &LiteSVM, nft: &TmNft) -> bool {
    token_supply(svm, &nft.mint) == 1
        && read::<TokenAccount>(svm, &nft.token).amount == 1
        && exists(svm, &nft.metadata)
        && exists(svm, &nft.edition)
        && nft.token_record.is_none_or(|r| exists(svm, &r))
}

/// True once Token Metadata has burned the NFT and closed what it closes (§4.7 step 3).
fn retired(svm: &LiteSVM, nft: &TmNft) -> bool {
    token_supply(svm, &nft.mint) == 0
        && !exists(svm, &nft.token)
        && !exists(svm, &nft.edition)
        && nft.token_record.is_none_or(|r| !exists(svm, &r))
        && svm
            .get_account(&nft.metadata)
            .is_none_or(|a| a.lamports == 0 || a.data.first().is_none_or(|k| *k == 0))
}

/// A delegate that has neither locked nor listed the NFT cannot stop its owner: an NFT with a
/// standard delegate and a pNFT with a transfer, utility, staking or locked-transfer delegate retire
/// completely, as does a pNFT with a rule set. Each pNFT case runs twice, the second time with
/// Metaplex's rule set: Token Metadata then refuses the delegation without the rule set's accounts,
/// checks it through Token Auth Rules and records the rule set revision it used. Token Metadata's
/// burn takes no rule-set accounts, so the rule set is never consulted at intake.
#[test]
fn delegated_and_rule_set_nfts_retire_completely() {
    let mut pilot = Pilot::activated(1_000);
    let alice = pilot.user();
    let market = pilot.user();
    let rule_set = load_mainnet_account(&mut pilot.svm, METAPLEX_RULE_SET);

    let mut cases = vec![("NFT, standard delegate".to_string(), TmSpec::nft(), Some(Delegate::Standard), None)];
    for rules in [None, Some(rule_set)] {
        let with = if rules.is_some() { ", with a rule set" } else { "" };
        for kind in [Delegate::Transfer, Delegate::Utility, Delegate::Staking, Delegate::LockedTransfer] {
            let spec = TmSpec { rule_set: rules, ..TmSpec::pnft() };
            cases.push((format!("pNFT, {kind:?} delegate{with}"), spec, Some(kind), rules));
        }
    }
    cases.push(("pNFT with a rule set, no delegate".to_string(), TmSpec { rule_set: Some(rule_set), ..TmSpec::pnft() }, None, None));

    for (i, (name, spec, kind, rules)) in cases.into_iter().enumerate() {
        let nft = pilot.permitted_tm(&alice.pubkey(), spec, 5);
        if let Some(kind) = kind {
            if rules.is_some() {
                // The rule set is enforced, not only named: without its accounts Token Metadata
                // refuses the delegation (`MissingAuthorizationRules`, 0x8a).
                let refused = try_delegate(&mut pilot.svm, &alice, &nft, kind, &market.pubkey(), None);
                expect_error(refused, "custom program error: 0x8a");
            }
            delegate(&mut pilot.svm, &alice, &nft, kind, &market.pubkey(), rules);
            if nft.token_record.is_some() {
                let record = token_record(&pilot.svm, &nft);
                assert_eq!(record.delegate, Some(market.pubkey()), "{name}");
                assert_eq!(record.rule_set_revision.is_some(), rules.is_some(), "{name}: {:?}", record.rule_set_revision);
                println!("{name:<50} delegate role {:?}, rule set revision {:?}", record.delegate_role, record.rule_set_revision);
            }
        }
        let paid = pilot.balance(&alice.pubkey());
        pilot.retire_nft(&alice, &nft).unwrap_or_else(|e| panic!("{name}:\n{e}"));
        assert!(retired(&pilot.svm, &nft), "{name}");
        assert_eq!(pilot.balance(&alice.pubkey()), paid + 5, "{name}");
        let receipt: RetirementReceipt = read(&pilot.svm, &receipt_address(&nft.mint));
        assert_eq!(receipt.sequence, i as u64 + 1, "{name}");
    }
}

/// A locked NFT (staked, for example) or a pNFT listed through a sale delegate is refused and
/// nothing changes: a locked NFT's token account is frozen, Token Metadata will not burn a locked
/// pNFT (`LockedToken`, 0x9b) and will not burn a listed one (`IncorrectTokenState`, 0xa4). Once
/// the delegate unlocks it, or the owner revokes the sale delegate, the same permit retires it.
/// Each pNFT case runs twice, the second time with Metaplex's rule set; a utility, staking or
/// locked-transfer delegate can lock.
#[test]
fn locked_or_listed_nfts_are_refused_until_released() {
    let mut pilot = Pilot::activated(1_000);
    let alice = pilot.user();
    let other = pilot.user();
    let rule_set = load_mainnet_account(&mut pilot.svm, METAPLEX_RULE_SET);

    let mut cases = vec![("locked NFT".to_string(), TmSpec::nft(), Delegate::Standard, true, "Account is frozen", None)];
    for rules in [None, Some(rule_set)] {
        let with = if rules.is_some() { ", with a rule set" } else { "" };
        let spec = TmSpec { rule_set: rules, ..TmSpec::pnft() };
        for kind in [Delegate::Utility, Delegate::Staking, Delegate::LockedTransfer] {
            cases.push((format!("pNFT locked by a {kind:?} delegate{with}"), spec.clone(), kind, true, "custom program error: 0x9b", rules));
        }
        cases.push((format!("pNFT listed through a sale delegate{with}"), spec, Delegate::Sale, false, "custom program error: 0xa4", rules));
    }

    for (name, spec, kind, lock, refusal, rules) in cases {
        let nft = pilot.permitted_tm(&alice.pubkey(), spec, 5);
        delegate(&mut pilot.svm, &alice, &nft, kind, &other.pubkey(), rules);
        if lock {
            send(&mut pilot.svm, &[lock_ix!(LockV1Builder, other, nft, rules)], &[&other]).unwrap();
        }
        if nft.token_record.is_some() {
            let record = token_record(&pilot.svm, &nft);
            let expected = if lock { TokenState::Locked } else { TokenState::Listed };
            assert_eq!(record.state, expected, "{name}");
            assert_eq!(record.rule_set_revision.is_some(), rules.is_some(), "{name}");
            if kind == Delegate::LockedTransfer {
                assert_eq!(record.delegate_role, Some(TokenDelegateRole::LockedTransfer), "{name}");
                assert_eq!(record.locked_transfer, Some(other.pubkey()), "{name}");
            }
        }

        let before = snapshot(&pilot);
        expect_error(pilot.retire_nft(&alice, &nft), refusal);
        assert!(intact(&pilot.svm, &nft), "{name}");
        assert_eq!(snapshot(&pilot), before, "{name}");
        assert!(!read::<Permit>(&pilot.svm, &pilot.p.permit(&nft.mint)).used, "{name}");

        if lock {
            send(&mut pilot.svm, &[lock_ix!(UnlockV1Builder, other, nft, rules)], &[&other]).unwrap();
        } else {
            let revoke = RevokeSaleV1Builder::new()
                .delegate(other.pubkey())
                .metadata(nft.metadata)
                .master_edition(Some(nft.edition))
                .token_record(nft.token_record)
                .mint(nft.mint)
                .token(nft.token)
                .authority(alice.pubkey())
                .payer(alice.pubkey())
                .sysvar_instructions(sysvar::instructions::ID)
                .spl_token_program(Some(spl_token::ID))
                .authorization_rules_program(rules.map(|_| TOKEN_AUTH_RULES))
                .authorization_rules(rules)
                .instruction();
            send(&mut pilot.svm, &[revoke], &[&alice]).unwrap();
        }
        pilot.retire_nft(&alice, &nft).unwrap_or_else(|e| panic!("{name}, released:\n{e}"));
        assert!(retired(&pilot.svm, &nft), "{name}");
    }
}

/// A Token Metadata NFT on Token-2022 is refused before anything is burned: the intake accepts
/// legacy SPL Token mints only (§4.7 profile).
#[test]
fn a_token_2022_nft_is_refused() {
    let mut pilot = Pilot::activated(1_000);
    let alice = pilot.user();
    let admin = pilot.admin.insecure_clone();

    let mint = Keypair::new();
    let mut nft = TmNft::addresses(mint.pubkey(), alice.pubkey(), false);
    nft.token = get_associated_token_address_with_program_id(&alice.pubkey(), &mint.pubkey(), &spl_token_2022::ID);
    let create = CreateV1Builder::new()
        .metadata(nft.metadata)
        .master_edition(Some(nft.edition))
        .mint(mint.pubkey(), true)
        .authority(admin.pubkey())
        .payer(admin.pubkey())
        .update_authority(admin.pubkey(), true)
        .spl_token_program(Some(spl_token_2022::ID))
        .name("junk-2022".to_string())
        .uri("https://example.invalid/junk-2022.json".to_string())
        .seller_fee_basis_points(0)
        .token_standard(TokenStandard::NonFungible)
        .print_supply(PrintSupply::Zero)
        .instruction();
    let mint_to = MintV1Builder::new()
        .token(nft.token)
        .token_owner(Some(alice.pubkey()))
        .metadata(nft.metadata)
        .master_edition(Some(nft.edition))
        .mint(mint.pubkey())
        .authority(admin.pubkey())
        .payer(admin.pubkey())
        .spl_token_program(spl_token_2022::ID)
        .amount(1)
        .instruction();
    send(&mut pilot.svm, &[create, mint_to], &[&admin, &mint]).unwrap();
    assert_eq!(pilot.svm.get_account(&mint.pubkey()).unwrap().owner, spl_token_2022::ID);

    pilot.permit(&nft.mint, &alice.pubkey(), 5).unwrap();
    let before = snapshot(&pilot);
    expect_error(pilot.retire_nft(&alice, &nft), "AccountOwnedByWrongProgram");
    assert_eq!(snapshot(&pilot), before);
    assert!(exists(&pilot.svm, &nft.metadata) && exists(&pilot.svm, &nft.edition));
    // A mint's supply is the u64 after its 36-byte optional mint authority, in both token programs.
    let data = pilot.svm.get_account(&mint.pubkey()).unwrap().data;
    assert_eq!(u64::from_le_bytes(data[36..44].try_into().unwrap()), 1);
}
