#!/usr/bin/env bash
# A local stack for the web app's Bins pages: a fresh local validator with the built program and
# the pinned Metaplex binaries, seeded by client/scripts/ui-seed.ts (a test Bin, a test wallet
# with permitted junk, one receipt in the history). It writes the app's settings to
# <repo>/.env.development.local and then keeps the validator running until this script is stopped.
# Start the app next to it with `npm run dev` in the repository root and open /bins.
#   BINS_CLOSE_AFTER_SECONDS=150   how soon after activation anyone can close the campaign
#   npm --prefix client run ui-seed -- close   (with BINS_KEYPAIR=target/localnet-admin.json) closes it now
# Needs Agave 4.x on AGAVE_BIN.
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
[[ -f target/localnet-admin.json ]] || "$AGAVE_BIN/solana-keygen" new --no-bip39-passphrase --silent -o target/localnet-admin.json >/dev/null
[[ -f target/localnet-upgrader.json ]] || "$AGAVE_BIN/solana-keygen" new --no-bip39-passphrase --silent -o target/localnet-upgrader.json >/dev/null
(cd client && [[ -d node_modules ]] || npm ci --no-fund --no-audit)
rm -f target/ui-ready

"$AGAVE_BIN/solana-test-validator" --reset --ledger target/ui-ledger --quiet \
  --upgradeable-program "$PROGRAM_ID" target/deploy/bitkoko_bins.so target/localnet-upgrader.json \
  --bpf-program "$CORE_ID" fixtures/mpl_core.so \
  --bpf-program "$TOKEN_METADATA_ID" fixtures/mpl_token_metadata.so > target/ui-validator.log 2>&1 &
VALIDATOR=$!
trap 'kill $VALIDATOR 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do "$AGAVE_BIN/solana" cluster-version -u "$RPC" >/dev/null 2>&1 && break; sleep 1; done
"$AGAVE_BIN/solana" airdrop 50 -u "$RPC" "$("$AGAVE_BIN/solana-keygen" pubkey target/localnet-admin.json)" >/dev/null
"$AGAVE_BIN/solana" airdrop 5 -u "$RPC" "$("$AGAVE_BIN/solana-keygen" pubkey target/localnet-upgrader.json)" >/dev/null

(cd client && BINS_KEYPAIR=../target/localnet-admin.json BINS_UPGRADE_KEYPAIR=../target/localnet-upgrader.json BINS_RPC_URL="$RPC" npm run -s ui-seed)
touch target/ui-ready
echo "The validator stays up at $RPC. Stop this script to stop it."
wait $VALIDATOR
