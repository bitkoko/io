#!/usr/bin/env bash
# Shows the Trident fuzz harness catches real bugs. Builds deliberately broken copies of the
# program into target/mutant-*/, fuzzes each, and requires the expected finding. Each mutated
# source file is copied first and that copy put back right after the build (also on any early
# exit), so uncommitted work is kept; target/deploy/ is never touched.
#   cost-at-p        close_campaign prices the Bin at P instead of the supply left (the D1 bug
#                    fixed in step 2)      -> "after close_campaign: Bin cost"
#   no-permit-owner  Core intake no longer checks that the signer is the permit's owner
#                                          -> a Core intake the model expected to be rejected
#   revoked-pays     intake no longer refuses a revoked permit
#                                          -> an intake on a revoked permit accepted, directly or
#                                             with an older revision swapped in as the permit
#                                             (account 4 of every intake)
#   reserve-counted  redemption counts the reserve's tokens as outstanding (D2 Part 1 undone)
#                                          -> a redemption the model expected to pass, refused
#   no-burn-limit    redemption ignores the redeemer's max_tokens_to_burn (F2 undone)
#                                          -> a redemption above its limit accepted
#   return-with-tokens  return_unclaimed_bin no longer requires zero outstanding (F1 too loose)
#                                          -> a return the model expected to be refused, accepted
#   admin-is-upgrader   init_config no longer refuses the upgrade authority as admin (F5 undone)
#                                          -> init_config naming the upgrader accepted
# Then fuzzes the real source, which must have no findings. Every build here is SBPF v0: Trident's VM
# cannot run v3. Needs Agave 4.x and trident-cli 0.12.0.
set -euo pipefail
cd "$(dirname "$0")/.."
SBF=${SBF:-~/.local/share/solana/agave-v4.3.2/solana-release/bin/cargo-build-sbf}
SBF=${SBF/#\~/$HOME}
ITERATIONS=${ITERATIONS:-2000}
BACKUP=$(mktemp -d)
MUTATED=""   # the source file currently mutated, if any
restore() {
  if [[ -n "$MUTATED" ]]; then
    cp "$BACKUP/original" "$MUTATED"
    cmp -s "$BACKUP/original" "$MUTATED" || { echo "could not restore $MUTATED" >&2; exit 1; }
    MUTATED=""
  fi
}
cp trident-tests/Trident.toml target/Trident.toml.real
trap 'restore; cp target/Trident.toml.real trident-tests/Trident.toml; rm -rf "$BACKUP"' EXIT

mutate() { # file, exact old text, new text
  cp "$1" "$BACKUP/original"
  MUTATED=$1
  python3 - "$1" "$2" "$3" <<'PY'
import sys
path, old, new = sys.argv[1:]
text = open(path).read()
assert text.count(old) == 1, f"{path}: mutation site not found once"
open(path, "w").write(text.replace(old, new))
PY
}

build() { # name
  "$SBF" --arch v0 --manifest-path programs/bitkoko_bins/Cargo.toml --sbf-out-dir "target/mutant-$1" >/dev/null 2>&1
  restore
}

fuzz() { # program .so path, log name; prints the number of findings
  sed "s|../target/fuzz/bitkoko_bins.so|$1|" target/Trident.toml.real > trident-tests/Trident.toml
  (cd trident-tests && BINS_FUZZ_ITERATIONS=$ITERATIONS trident fuzz run --with-exit-code fuzz_bins > "../target/$2.log" 2>&1 || true)
  grep -c '^FINDING' "target/$2.log" || true
}

mutate programs/bitkoko_bins/src/instructions/close_campaign.rs '        bin.cost = remaining;' '        bin.cost = paid;'
build cost-at-p
mutate programs/bitkoko_bins/src/instructions/retire_and_reward.rs ',
        has_one = owner @ BinsError::WrongAssetOwner
    )]
    pub permit: Account<'"'"'info, Permit>,' '
    )]
    pub permit: Account<'"'"'info, Permit>,'
build no-permit-owner
mutate programs/bitkoko_bins/src/intake.rs '    require!(!permit_revoked, BinsError::PermitRevoked);' '    let _ = permit_revoked;'
build revoked-pays
mutate programs/bitkoko_bins/src/instructions/redeem_bin.rs '.checked_sub(accounts.reserve.amount)' '.checked_sub(0)'
build reserve-counted
mutate programs/bitkoko_bins/src/instructions/redeem_bin.rs '    require!(outstanding <= max_tokens_to_burn, BinsError::BurnAboveMaximum);' '    let _ = max_tokens_to_burn;'
build no-burn-limit
mutate programs/bitkoko_bins/src/instructions/return_unclaimed_bin.rs '    require!(outstanding == 0, BinsError::TokensOutstanding);' '    let _ = outstanding;'
build return-with-tokens
mutate programs/bitkoko_bins/src/instructions/init_config.rs '    require_keys_neq!(admin, ctx.accounts.authority.key(), BinsError::AdminIsUpgradeAuthority);' ''
build admin-is-upgrader

status=0
expect() { # name, finding pattern
  local n; n=$(fuzz "../target/mutant-$1/bitkoko_bins.so" "fuzz-mutant-$1")
  local hits; hits=$(grep -cE "^FINDING.*$2" "target/fuzz-mutant-$1.log" || true)
  local other=$((n - hits))
  echo "mutant $1: $n findings, $hits of the expected kind, $other other"
  if [[ $hits -eq 0 || $other -ne 0 ]]; then status=1; fi
}
expect cost-at-p "after close_campaign: Bin cost"
expect no-permit-owner "intake Core: not the permit's owner"
expect revoked-pays "intake .*(: permit revoked|account 4 swapped: the program accepted)"
expect reserve-counted "redeem_bin: the program rejected it"
expect no-burn-limit "redeem_bin: the program accepted it"
expect return-with-tokens "return_unclaimed_bin: the program accepted it"
expect admin-is-upgrader "init_config naming the upgrader"

"$SBF" --arch v0 --manifest-path programs/bitkoko_bins/Cargo.toml --sbf-out-dir target/fuzz >/dev/null 2>&1
real=$(fuzz ../target/fuzz/bitkoko_bins.so fuzz-real)
echo "real build: $real findings"
[[ $real -eq 0 ]] || status=1
[[ $status -eq 0 ]] && echo "PASS: the harness catches all seven planted bugs and finds nothing in the real build" || echo "FAIL"
exit $status
