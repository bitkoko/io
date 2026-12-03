//! Spec §7 item 6: random sequences of intakes (Core assets, Token Metadata NFTs and pNFTs, and
//! SPL tokens, mixed), holder burns, transfers (including straight into the reserve), pauses, a
//! close, redemption attempts with a burn limit, and returns of an unclaimed Bin (§4.9). After
//! every step the §5 identities must
//! hold, and every outcome must be the one the rules predict: a transaction that should fail
//! fails with the expected error, and one that should succeed succeeds.

mod common;
use common::*;

const COST: u64 = 120;
const SEEDS: u64 = 20;
const STEPS: usize = 50;

/// How often each outcome happened across all seeds, so the test cannot pass vacuously.
#[derive(Default, Debug)]
struct Coverage {
    intakes: u32,
    intakes_by_method: std::collections::BTreeMap<&'static str, u32>,
    intakes_rejected: std::collections::BTreeMap<&'static str, u32>,
    holder_burns: u32,
    sent_to_reserve: u32,
    transfers: u32,
    consolidations: u32,
    pause_toggles: u32,
    closes: u32,
    returns: u32,
    redemptions: u32,
    redemptions_rejected: u32,
    redemptions_above_max: u32,
    abandonments: u32,
    unclaimed_returns: u32,
    unclaimed_rejected: u32,
}

/// A permitted source of any intake method.
#[derive(Clone, Copy)]
enum Junk {
    Core(Pubkey),
    Nft(TmNft),
    Tokens(Pubkey),
}

/// Raw units of each SPL junk position, all of which the permit retires.
const TOKENS_HELD: u64 = 1_000;

impl Junk {
    fn method(&self) -> &'static str {
        match self {
            Junk::Core(_) => "core",
            Junk::Nft(nft) if nft.token_record.is_some() => "pnft",
            Junk::Nft(_) => "nft",
            Junk::Tokens(_) => "spl",
        }
    }

    fn receipt(&self, pilot: &Pilot, owner: &Pubkey) -> Pubkey {
        match self {
            Junk::Core(asset) => receipt_address(asset),
            Junk::Nft(nft) => receipt_address(&nft.mint),
            Junk::Tokens(mint) => token_receipt_address(&pilot.p.token_permit(mint, owner)),
        }
    }

    fn retire(&self, pilot: &mut Pilot, owner: &Keypair) -> Result<u64, String> {
        match self {
            Junk::Core(asset) => pilot.retire(owner, asset),
            Junk::Nft(nft) => pilot.retire_nft(owner, nft),
            Junk::Tokens(mint) => pilot.retire_tokens(owner, mint),
        }
    }

    fn intact(&self, pilot: &Pilot) -> bool {
        match self {
            Junk::Core(asset) => !is_burned(&pilot.svm, asset),
            Junk::Nft(nft) => token_supply(&pilot.svm, &nft.mint) == 1,
            Junk::Tokens(mint) => token_supply(&pilot.svm, mint) == TOKENS_HELD,
        }
    }
}

/// xorshift64: deterministic, so a failing seed can be replayed.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// What the test tracks independently of the program.
#[derive(Default)]
struct Model {
    paused: bool,
    /// Rewards of successful intakes, in order, with their receipt addresses.
    receipts: Vec<Pubkey>,
    paid: u64,
    /// Tokens holders burned themselves (E).
    holder_burned: u64,
    /// Tokens sent straight into the reserve while the campaign was active.
    sent_to_reserve: u64,
    /// Set by a successful close: (burned at close, cost after close).
    closed: Option<(u64, u64)>,
    /// Set by a successful redemption: tokens burned (D).
    redeemed: Option<u64>,
    returned: bool,
}

#[test]
fn random_sequences_keep_the_accounting_identities() {
    let mut cov = Coverage::default();
    for seed in 1..=SEEDS {
        run(seed, &mut cov);
    }
    println!("{cov:#?}");
    for code in ["IntakePaused", "CampaignNotActive", "BudgetExhausted"] {
        assert!(cov.intakes_rejected.contains_key(code), "no intake was rejected with {code}");
    }
    for method in ["core", "nft", "pnft", "spl"] {
        assert!(cov.intakes_by_method.get(method).is_some_and(|n| *n >= 5), "too few {method} intakes");
    }
    assert!(cov.intakes > 0 && cov.holder_burns > 0 && cov.sent_to_reserve > 0 && cov.transfers > 0);
    assert!(cov.closes > 0 && cov.returns > 0 && cov.redemptions >= 5 && cov.redemptions_rejected > 0);
    assert!(cov.redemptions_above_max > 0 && cov.unclaimed_returns > 0 && cov.unclaimed_rejected > 0);
}

fn run(seed: u64, cov: &mut Coverage) {
    let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
    let mut pilot = Pilot::activated(COST);
    let users: Vec<Keypair> = (0..3).map(|_| pilot.user()).collect();

    // Twelve permitted junk sources, three of each method, rewards 1..=25: together more than
    // the budget.
    let mut pending: Vec<(usize, Junk, u64)> = vec![];
    for i in 0..12 {
        let owner = i % users.len();
        let key = users[owner].pubkey();
        let reward = 1 + rng.below(25);
        let junk = match i % 4 {
            0 => Junk::Core(pilot.permitted_junk(&key, reward)),
            1 => Junk::Nft(pilot.permitted_tm(&key, TmSpec::nft(), reward)),
            2 => Junk::Nft(pilot.permitted_tm(&key, TmSpec::pnft(), reward)),
            _ => Junk::Tokens(pilot.permitted_tokens(&key, TOKENS_HELD, TOKENS_HELD, reward)),
        };
        pending.push((owner, junk, reward));
    }

    let mut m = Model::default();
    for step in 0..STEPS {
        let context = format!("seed {seed}, step {step}");
        match rng.below(100) {
            0..=39 if !pending.is_empty() => {
                let (owner, junk, reward) = pending.remove(rng.below(pending.len() as u64) as usize);
                let campaign = pilot.campaign();
                let bin = pilot.bin();
                let expected = if m.paused {
                    Some("IntakePaused")
                } else if bin.status != BinStatus::Active {
                    Some("BinNotActive")
                } else if campaign.status != CampaignStatus::Active {
                    Some("CampaignNotActive")
                } else if reward > campaign.unallocated {
                    Some("BudgetExhausted")
                } else {
                    None
                };
                let result = junk.retire(&mut pilot, &users[owner]);
                match expected {
                    Some(code) => {
                        expect_error(result, code);
                        *cov.intakes_rejected.entry(code).or_default() += 1;
                        assert!(junk.intact(&pilot), "{context}: rejected intake destroyed the source");
                    }
                    None => {
                        result.unwrap_or_else(|e| panic!("{context}: {} intake failed:\n{e}", junk.method()));
                        assert!(!junk.intact(&pilot), "{context}: intake left the source intact");
                        cov.intakes += 1;
                        *cov.intakes_by_method.entry(junk.method()).or_default() += 1;
                        m.paid += reward;
                        m.receipts.push(junk.receipt(&pilot, &users[owner].pubkey()));
                    }
                }
            }
            40..=46 => {
                if let Some(holder) = richest(&pilot, &users) {
                    let amount = 1 + rng.below(pilot.balance(&users[holder].pubkey()));
                    pilot.holder_burn(&users[holder], amount);
                    cov.holder_burns += 1;
                    m.holder_burned += amount;
                }
            }
            47..=52 => {
                if let Some(holder) = richest(&pilot, &users) {
                    let amount = 1 + rng.below(pilot.balance(&users[holder].pubkey()).min(5));
                    pilot.send_to_reserve(&users[holder], amount);
                    cov.sent_to_reserve += 1;
                    if m.closed.is_none() {
                        m.sent_to_reserve += amount;
                    }
                }
            }
            53..=62 => {
                if let Some(from) = richest(&pilot, &users) {
                    let to = (from + 1 + rng.below(2) as usize) % users.len();
                    let amount = 1 + rng.below(pilot.balance(&users[from].pubkey()));
                    let to_key = users[to].pubkey();
                    pilot.give(&users[from], &to_key, amount);
                    cov.transfers += 1;
                }
            }
            63..=67 => {
                m.paused = rng.below(4) == 0;
                pilot.set_pause(m.paused).unwrap();
                cov.pause_toggles += 1;
            }
            68..=73 => {
                let open = pilot.bin().status == BinStatus::Active && pilot.campaign().status == CampaignStatus::Active;
                let reserve_before = pilot.reserve_balance();
                let supply_before = pilot.supply();
                let result = pilot.close_by_admin();
                if open {
                    result.unwrap_or_else(|e| panic!("{context}: close failed:\n{e}"));
                    let left = supply_before - reserve_before;
                    m.closed = Some((reserve_before, left));
                    m.returned = left == 0;
                    cov.closes += 1;
                    cov.returns += u32::from(m.returned);
                } else {
                    assert!(result.is_err(), "{context}: second close succeeded");
                }
            }
            74..=81 => {
                // Gather every token into the richest holder: the only way a redemption can happen.
                if let Some(to) = richest(&pilot, &users) {
                    let to_key = users[to].pubkey();
                    for from in (0..users.len()).filter(|i| *i != to) {
                        let amount = pilot.balance(&users[from].pubkey());
                        if amount > 0 {
                            pilot.give(&users[from], &to_key, amount);
                        }
                    }
                    cov.consolidations += 1;
                }
            }
            82..=85 => {
                // Every holder gives up: all their tokens go into the reserve.
                for user in &users {
                    let amount = pilot.balance(&user.pubkey());
                    if amount > 0 {
                        pilot.send_to_reserve(user, amount);
                        if m.closed.is_none() {
                            m.sent_to_reserve += amount;
                        }
                    }
                }
                cov.abandonments += 1;
            }
            86..=90 => {
                // §4.9: anyone may return an unclaimed Bin, to its recovery recipient only.
                let caller = &users[rng.below(users.len() as u64) as usize];
                let should_work = pilot.bin().status == BinStatus::Active
                    && pilot.campaign().status == CampaignStatus::Closed
                    && pilot.outstanding() == 0;
                let result = pilot.return_unclaimed(caller);
                if should_work {
                    result.unwrap_or_else(|e| panic!("{context}: return failed:\n{e}"));
                    m.returned = true;
                    cov.unclaimed_returns += 1;
                } else {
                    assert!(result.is_err(), "{context}: return should have failed");
                    cov.unclaimed_rejected += 1;
                }
            }
            _ => {
                let Some(redeemer) = richest(&pilot, &users) else { continue };
                let bin = pilot.bin();
                let campaign = pilot.campaign();
                let held = pilot.balance(&users[redeemer].pubkey());
                // §4.6: redemption burns every token outstanding, which never exceeds the cost.
                let outstanding = pilot.outstanding();
                assert!(outstanding <= bin.cost || bin.status != BinStatus::Active, "{context}: outstanding above the cost");
                // The redeemer's limit: usually the amount outstanding, sometimes one short of it.
                let max = if rng.below(4) == 0 { outstanding.saturating_sub(1) } else { outstanding };
                let open = bin.status == BinStatus::Active
                    && (campaign.status == CampaignStatus::Closed || campaign.unallocated == 0)
                    && outstanding > 0;
                let should_work = open && max >= outstanding && held >= outstanding;
                let recipient = users[redeemer].pubkey();
                let result = pilot.redeem_at_most(&users[redeemer], &recipient, max);
                if open && max < outstanding {
                    assert!(result.as_ref().is_err_and(|e| e.contains("BurnAboveMaximum")), "{context}: burned above the limit");
                    cov.redemptions_above_max += 1;
                }
                if should_work {
                    result.unwrap_or_else(|e| panic!("{context}: redemption failed:\n{e}"));
                    m.redeemed = Some(outstanding);
                    cov.redemptions += 1;
                    assert_eq!(asset_owner(&pilot.svm, &pilot.bin_asset), recipient);
                    if m.closed.is_none() {
                        // A fully paid campaign closes on redemption; nothing was burned at close,
                        // and redemption never changes the cost (still C).
                        m.closed = Some((0, bin.cost));
                    }
                } else {
                    assert!(result.is_err(), "{context}: redemption should have failed");
                    cov.redemptions_rejected += 1;
                }
            }
        }
        check(&pilot, &users, &m, &context);
    }
}

/// Index of the user holding the most tokens, if anyone holds any.
fn richest(pilot: &Pilot, users: &[Keypair]) -> Option<usize> {
    (0..users.len())
        .map(|i| (pilot.balance(&users[i].pubkey()), i))
        .filter(|(held, _)| *held > 0)
        .max()
        .map(|(_, i)| i)
}

fn check(pilot: &Pilot, users: &[Keypair], m: &Model, context: &str) {
    let campaign = pilot.campaign();
    let bin = pilot.bin();
    let supply = pilot.supply();
    let reserve = pilot.reserve_balance();
    let held: u64 = users.iter().map(|u| pilot.balance(&u.pubkey())).sum();

    // Every token is either held by a user or in the reserve.
    assert_eq!(supply, held + reserve, "{context}: supply = holdings + reserve");

    // §5: S = C - burned at close - D - E.
    let burned_at_close = m.closed.map_or(0, |(burned, _)| burned);
    let redeemed = m.redeemed.unwrap_or(0);
    assert_eq!(campaign.burned_at_close, burned_at_close, "{context}: burned at close");
    assert_eq!(supply, COST - burned_at_close - redeemed - m.holder_burned, "{context}: supply identity");

    // Intake accounting and history.
    assert_eq!(campaign.paid, m.paid, "{context}: P");
    assert_eq!(bin.receipt_count, m.receipts.len() as u64, "{context}: receipt count");
    assert_eq!(bin.history_head, recompute_head(&pilot.svm, &m.receipts), "{context}: history head");

    match campaign.status {
        CampaignStatus::Active => {
            assert_eq!(campaign.budget, COST, "{context}: B = C");
            assert_eq!(campaign.budget, campaign.unallocated + campaign.paid, "{context}: B = U + P");
            assert_eq!(reserve, campaign.unallocated + m.sent_to_reserve, "{context}: reserve = U + direct transfers");
        }
        CampaignStatus::Closed => {
            assert_eq!(campaign.unallocated, 0, "{context}: U = 0 after close");
            if let Some((_, cost)) = m.closed {
                if !m.returned {
                    assert_eq!(bin.cost, cost, "{context}: cost fixed at the supply left at close");
                }
            }
        }
    }

    // Where the Bin is.
    let owner = asset_owner(&pilot.svm, &pilot.bin_asset);
    match bin.status {
        BinStatus::Active => assert_eq!(owner, pilot.p.bin, "{context}: active Bin is vaulted"),
        BinStatus::Returned => {
            assert!(m.returned, "{context}: unexpected return");
            assert_eq!(owner, pilot.admin.pubkey(), "{context}: returned Bin is the admin's");
        }
        BinStatus::Redeemed => assert!(m.redeemed.is_some(), "{context}: unexpected redemption"),
    }
}
