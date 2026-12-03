#!/usr/bin/env bash
# Review 5u regression probe for the client (findings F3 and F4; client/scripts/review-5u-probe.ts).
# Loads this checkout's program on a fresh local validator and checks that the client accepts only
# the deployment it was given. Then it upgrades the program twice: with the same bytes, which the
# client must still accept, and with a different build (the fuzz harness's no-burn-limit mutant,
# from scripts/fuzz-check-harness.sh), which every builder and read must refuse. Needs Agave 4.x.
set -euo pipefail
cd "$(dirname "$0")/.."
AGAVE_BIN=${AGAVE_BIN:-~/.local/share/solana/agave-v4.3.2/solana-release/bin}
AGAVE_BIN=${AGAVE_BIN/#\~/$HOME}
RPC=http://127.0.0.1:8899
PROGRAM_ID=$(python3 -c "import json; print(json.load(open('idl/bitkoko_bins.json'))['address'])")
OTHER_BUILD=${OTHER_BUILD:-target/mutant-no-burn-limit/bitkoko_bins.so}

[[ -f target/deploy/bitkoko_bins.so ]] || { echo "Build the program first (README)." >&2; exit 1; }
[[ -f "$OTHER_BUILD" ]] || { echo "No other build at $OTHER_BUILD: run scripts/fuzz-check-harness.sh first." >&2; exit 1; }
[[ -f target/localnet-upgrader.json ]] || "$AGAVE_BIN/solana-keygen" new --no-bip39-passphrase --silent -o target/localnet-upgrader.json >/dev/null
(cd client && [[ -d node_modules ]] || npm ci --no-fund --no-audit)

# SIMD-0500 (no new SBPF v0-v2 deployments) is active on a test validator by default, as on devnet;
# deactivated here because the other build is the fuzz harness's, which is v0 (Trident cannot run v3).
"$AGAVE_BIN/solana-test-validator" --reset --ledger target/probe-ledger --quiet \
  --deactivate-feature B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g \
  --upgradeable-program "$PROGRAM_ID" target/deploy/bitkoko_bins.so target/localnet-upgrader.json > target/probe-validator.log 2>&1 &
VALIDATOR=$!
trap 'kill $VALIDATOR 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do "$AGAVE_BIN/solana" cluster-version -u "$RPC" >/dev/null 2>&1 && break; sleep 1; done
"$AGAVE_BIN/solana" airdrop 20 -u "$RPC" "$("$AGAVE_BIN/solana-keygen" pubkey target/localnet-upgrader.json)" >/dev/null

upgrade() { # .so path
  sleep 2 # a program cannot be redeployed in the slot it was last deployed in
  "$AGAVE_BIN/solana" program deploy "$1" --program-id "$PROGRAM_ID" -u "$RPC" \
    --keypair target/localnet-upgrader.json --upgrade-authority target/localnet-upgrader.json >target/probe-deploy.log 2>&1 || { cat target/probe-deploy.log >&2; exit 1; }
}

cd client
npx tsx scripts/review-5u-probe.ts before
(cd .. && upgrade target/deploy/bitkoko_bins.so)
npx tsx scripts/review-5u-probe.ts same
(cd .. && upgrade "$OTHER_BUILD")
npx tsx scripts/review-5u-probe.ts changed
echo "PASS: the client accepts only the given deployment and notices both upgrades"
