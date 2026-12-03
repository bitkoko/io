#!/usr/bin/env bash
# Runs the full pilot loop (client/scripts/demo.ts) against a fresh local validator that has the
# built program (deployed upgradeable, a separate upgrade-authority key that only signs init_config)
# and the pinned Metaplex Core and Token Metadata binaries preloaded. Needs Agave 4.x on AGAVE_BIN.
# Writes a run record to runs/localnet-<time>.json, runs the post-checks, and stops the validator.
set -euo pipefail
cd "$(dirname "$0")/.."
AGAVE_BIN=${AGAVE_BIN:-~/.local/share/solana/agave-v4.3.2/solana-release/bin}
AGAVE_BIN=${AGAVE_BIN/#\~/$HOME}
RPC=http://127.0.0.1:8899
PROGRAM_ID=$(python3 -c "import json; print(json.load(open('idl/bitkoko_bins.json'))['address'])")
CORE_ID=CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d
TOKEN_METADATA_ID=metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s

[[ -f target/deploy/bitkoko_bins.so ]] || { echo "Build the program first (README)." >&2; exit 1; }
[[ -f fixtures/mpl_core.so && -f fixtures/mpl_token_metadata.so ]] || scripts/fetch-fixtures.sh
# The admin key.
[[ -f target/localnet-admin.json ]] || "$AGAVE_BIN/solana-keygen" new --no-bip39-passphrase --silent -o target/localnet-admin.json >/dev/null
# The upgrade authority, a separate key: it signs init_config, which names the admin (D8).
[[ -f target/localnet-upgrader.json ]] || "$AGAVE_BIN/solana-keygen" new --no-bip39-passphrase --silent -o target/localnet-upgrader.json >/dev/null

"$AGAVE_BIN/solana-test-validator" --reset --ledger target/test-ledger --quiet \
  --upgradeable-program "$PROGRAM_ID" target/deploy/bitkoko_bins.so target/localnet-upgrader.json \
  --bpf-program "$CORE_ID" fixtures/mpl_core.so \
  --bpf-program "$TOKEN_METADATA_ID" fixtures/mpl_token_metadata.so > target/validator.log 2>&1 &
VALIDATOR=$!
trap 'kill $VALIDATOR 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do "$AGAVE_BIN/solana" cluster-version -u "$RPC" >/dev/null 2>&1 && break; sleep 1; done

"$AGAVE_BIN/solana" airdrop 50 -u "$RPC" "$("$AGAVE_BIN/solana-keygen" pubkey target/localnet-admin.json)" >/dev/null
"$AGAVE_BIN/solana" airdrop 5 -u "$RPC" "$("$AGAVE_BIN/solana-keygen" pubkey target/localnet-upgrader.json)" >/dev/null

cd client
[[ -d node_modules ]] || npm ci --no-fund --no-audit
BINS_KEYPAIR=../target/localnet-admin.json BINS_UPGRADE_KEYPAIR=../target/localnet-upgrader.json BINS_RPC_URL="$RPC" npm run -s demo
# The must-fail checks and the client's permit lookups, on the same validator (POST_CHECKS=0 skips).
[[ "${POST_CHECKS:-1}" == 0 ]] || BINS_KEYPAIR=../target/localnet-admin.json BINS_RPC_URL="$RPC" npm run -s post-checks
