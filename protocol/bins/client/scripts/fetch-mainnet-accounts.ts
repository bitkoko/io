// Copies a few real mainnet accounts into ../fixtures/mainnet-accounts/<label>.json for the intake
// tests: SPL mints of real tokens (tests/mainnet_tokens.rs) and Metaplex's default Token Auth Rules
// rule set, which most pNFTs name (tests/nft_states.rs). Read-only: it calls getAccountInfo-style
// RPC methods on mainnet and never signs or sends anything.
//
// Usage: npm run fetch-mainnet-accounts   (BINS_MAINNET_RPC_URL overrides the public endpoint)

import { Connection, PublicKey } from "@solana/web3.js";
import { mkdirSync, writeFileSync } from "node:fs";

const RPC = process.env.BINS_MAINNET_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const AUTH_RULES = new PublicKey("auth9SigNpDKz4sJJ1DfCTuZrZNSAgh9sFD3rboVmgg");

// Mints chosen for their layouts, not their value: supplies close to the u64 limit (BONK, SAMO),
// live mint and freeze authorities (USDC), 2021 coins that have since faded (COPE, MNGO), and a
// Token-2022 mint (PYUSD), which intake must refuse.
const ACCOUNTS: Record<string, string> = {
  "mint-bonk": "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  "mint-samo": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
  "mint-usdc": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "mint-cope": "8HGyAAB1yoM1ttS7pXjHMa3dukTFGQggnFFH3hJZgzQh",
  "mint-mngo": "MangoCzJ36AjZyKwVj3VnYU4GTonjfVEnJmvvWaxLac",
  "mint-pyusd-token-2022": "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo",
  "rule-set-metaplex-foundation": "eBJLFYPxJmMGKuFwpDWkzxZeUrad92kZRC5BJLpzyT9",
};

function summarize(owner: PublicKey, data: Buffer): Record<string, unknown> {
  const option = (offset: number) => (data.readUInt32LE(offset) ? new PublicKey(data.subarray(offset + 4, offset + 36)).toBase58() : null);
  if (owner.equals(TOKEN) || owner.equals(TOKEN_2022)) {
    // The 82-byte SPL mint: mint authority, supply, decimals, initialized, freeze authority.
    return {
      program: owner.equals(TOKEN) ? "SPL Token" : "Token-2022",
      supply: data.readBigUInt64LE(36).toString(),
      decimals: data[44],
      mintAuthority: option(0),
      freezeAuthority: option(46),
    };
  }
  if (owner.equals(AUTH_RULES)) {
    // RuleSet header: key, then the u64 offset of the revision map (version byte, u32 count, offsets).
    const revisionMap = Number(data.readBigUInt64LE(1));
    return { program: "Token Auth Rules", revisions: data.readUInt32LE(revisionMap + 1) };
  }
  throw new Error(`unexpected owner ${owner.toBase58()}`);
}

async function main() {
  const connection = new Connection(RPC, "finalized");
  mkdirSync(new URL("../../fixtures/mainnet-accounts/", import.meta.url), { recursive: true });
  const labels = Object.keys(ACCOUNTS);
  const addresses = labels.map((label) => new PublicKey(ACCOUNTS[label]));
  const { context, value } = await connection.getMultipleAccountsInfoAndContext(addresses, "finalized");
  labels.forEach((label, i) => {
    const info = value[i];
    if (!info) throw new Error(`${label}: ${addresses[i].toBase58()} not found`);
    const data = Buffer.from(info.data);
    const record = {
      label,
      address: addresses[i].toBase58(),
      fetchedFrom: RPC,
      slot: context.slot,
      fetchedAt: new Date().toISOString(),
      summary: summarize(info.owner, data),
      account: {
        address: addresses[i].toBase58(),
        owner: info.owner.toBase58(),
        lamports: info.lamports,
        executable: info.executable,
        data: data.toString("base64"),
      },
    };
    writeFileSync(new URL(`../../fixtures/mainnet-accounts/${label}.json`, import.meta.url), JSON.stringify(record, null, 2) + "\n");
    console.log(label.padEnd(30), JSON.stringify(record.summary));
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
