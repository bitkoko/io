#!/usr/bin/env bash
# Runs client/scripts/squads-init.ts: `init_config` through a Squads v4 vault transaction (spec §2,
# D8), on a fresh local validator with the built program deployed upgradeable (the deploy key
# target/localnet-admin.json holds the upgrade authority until the script hands it to the vault)
# and the pinned Squads v4 program with its program config preloaded. Needs Agave 4.x on
# AGAVE_BIN. Writes a run record to runs/squads-init-localnet-<time>.json and stops the validator.
set -euo pipefail
cd "$(dirname "$0")/.."
AGAVE_BIN=${AGAVE_BIN:-~/.local/share/solana/agave-v4.3.2/solana-release/bin}
AGAVE_BIN=${AGAVE_BIN/#\~/$HOME}
RPC=http://127.0.0.1:8899
PROGRAM_ID=$(python3 -c "import json; print(json.load(open('idl/bitkoko_bins.json'))['address'])")
SQUADS_ID=SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf

[[ -f target/deploy/bitkoko_bins.so ]] || { echo "Build the program first (README)." >&2; exit 1; }
(cd client && [[ -d node_modules ]] || npm ci --no-fund --no-audit)
[[ -f fixtures/squads_v4.so && -f fixtures/squads/program-config.json ]] || (cd client && NODE_PATH="$PWD/node_modules" ../scripts/fetch-fixtures.sh)
[[ -f target/localnet-admin.json ]] || "$AGAVE_BIN/solana-keygen" new --no-bip39-passphrase --silent -o target/localnet-admin.json >/dev/null

"$AGAVE_BIN/solana-test-validator" --reset --ledger target/squads-init-ledger --quiet \
  --upgradeable-program "$PROGRAM_ID" target/deploy/bitkoko_bins.so target/localnet-admin.json \
  --bpf-program "$SQUADS_ID" fixtures/squads_v4.so \
  --account-dir fixtures/squads > target/squads-init-validator.log 2>&1 &
VALIDATOR=$!
trap 'kill $VALIDATOR 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do "$AGAVE_BIN/solana" cluster-version -u "$RPC" >/dev/null 2>&1 && break; sleep 1; done

"$AGAVE_BIN/solana" airdrop 50 -u "$RPC" "$("$AGAVE_BIN/solana-keygen" pubkey target/localnet-admin.json)" >/dev/null
cd client
BINS_KEYPAIR=../target/localnet-admin.json BINS_RPC_URL="$RPC" npm run -s squads-init -- --time-lock "${TIME_LOCK:-5}"
# D8's deployment check on the result: upgrade authority = the multisig's vault, 2 of 3, the time
# lock, no config authority, and a config admin that is not the upgrade authority.
MULTISIG=$(node -e 'const fs=require("fs"); const f=fs.readdirSync("../runs").filter(n=>n.startsWith("squads-init-localnet-")).sort().pop(); console.log(JSON.parse(fs.readFileSync("../runs/"+f)).multisig)')
BINS_RPC_URL="$RPC" npm run -s check-upgrade-authority -- --multisig "$MULTISIG" --threshold 2 --time-lock "${TIME_LOCK:-5}"
