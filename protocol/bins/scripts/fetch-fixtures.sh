#!/usr/bin/env bash
# Fetches the real Metaplex Core, Token Metadata, Token Auth Rules, MPL-Hybrid, Core Candy Machine and Core Candy Guard
# programs and the Squads v4 multisig program from mainnet (read-only) for the LiteSVM tests and the local validator, and
# checks each against its pinned hash in fixtures/<name>.sha256. Pass --update to accept new
# binaries. Also copies Squads' program config and treasury accounts, which creating a multisig
# reads; those are not pinned (only the local Squads rehearsal uses them), and are kept as committed
# unless missing or --update is passed: the treasury's balance changes every day, and a test run
# should not change a tracked file.
set -euo pipefail
cd "$(dirname "$0")/.."

fetch() {
  local name=$1 id=$2
  solana program dump --url https://api.mainnet-beta.solana.com "$id" "fixtures/$name.so" >/dev/null
  local actual
  actual=$(shasum -a 256 "fixtures/$name.so" | cut -d' ' -f1)
  if [[ "${UPDATE:-}" == 1 || ! -f "fixtures/$name.sha256" ]]; then
    echo "$actual" > "fixtures/$name.sha256"
    echo "pinned $name.so $actual"
  elif [[ "$actual" != "$(cat "fixtures/$name.sha256")" ]]; then
    echo "$name.so changed on mainnet: $actual (pinned $(cat "fixtures/$name.sha256"))." >&2
    echo "Re-run the tests, then pin it with --update and record that in docs/BINS-HANDOFF.md." >&2
    return 1
  else
    echo "$name.so matches pinned $actual"
  fi
}

[[ "${1:-}" == "--update" ]] && UPDATE=1
fetch mpl_core CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d
fetch mpl_token_metadata metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s
fetch mpl_token_auth_rules auth9SigNpDKz4sJJ1DfCTuZrZNSAgh9sFD3rboVmgg
fetch squads_v4 SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf
# MPL-Hybrid (MPL-404), for the fraction spike only (tests/mpl_hybrid_fractions.rs); not called by Bins.
fetch mpl_hybrid MPL4o4wMzndgh8T1NVDxELQCj5UQfYTYEkabX3wNKtb
# Core Candy Machine and Core Candy Guard, for drops (docs/PROTOCOL-PLAN.md §19.2, F2); not called by Bins.
fetch mpl_core_candy_machine CMACYFENjoBMHzapRXyo1JZkVS6EtaDDzkjMrmQLvr4J
fetch mpl_core_candy_guard CMAGAKJ67e9hRZgfC5SFTbZH8MgEmtqazKXjmkaJjWTJ

# Squads' program config PDA (["multisig","program_config"]) and the treasury it names.
mkdir -p fixtures/squads
SQUADS_CONFIG=BSTq9w3kZwNwpBXJEvTZz2G9ZTNyKBvoSeXMvwb4cNZr
if [[ "${UPDATE:-}" == 1 || ! -f fixtures/squads/program-config.json || ! -f fixtures/squads/treasury.json ]]; then
  solana account --url https://api.mainnet-beta.solana.com "$SQUADS_CONFIG" --output json -o fixtures/squads/program-config.json >/dev/null
  # ProgramConfig: 8-byte discriminator, authority, multisig creation fee (u64), treasury.
  TREASURY=$(node -e 'const a=require(process.argv[1]); const d=Buffer.from(a.account.data[0],"base64"); console.log(new (require("@solana/web3.js").PublicKey)(d.subarray(48,80)).toBase58())' "$PWD/fixtures/squads/program-config.json" 2>/dev/null || true)
  if [[ -n "$TREASURY" ]]; then
    solana account --url https://api.mainnet-beta.solana.com "$TREASURY" --output json -o fixtures/squads/treasury.json >/dev/null
    echo "copied Squads program config $SQUADS_CONFIG and treasury $TREASURY"
  fi
else
  echo "kept the committed Squads program config and treasury (--update copies them again)"
fi
