// Copies the on-chain accounts of a few real mainnet Token Metadata NFTs and pNFTs into
// ../fixtures/mainnet-nfts/<label>.json, for the intake tests on old and unusual NFTs
// (tests/mainnet_nfts.rs). Read-only: it calls getAccountInfo-style RPC methods on mainnet and
// never signs or sends anything.
//
// Per NFT it saves the mint, the metadata, the edition and a verified collection's metadata: the
// accounts whose old or unusual layouts the tests are about. The test gives its own user the token
// account (and a pNFT's token record), because the holder lookup is rate-limited on public RPC.
//
// Usage: npm run fetch-mainnet-nfts   (BINS_MAINNET_RPC_URL overrides the public endpoint)

import { deserializeMetadata, TokenStandard } from "@metaplex-foundation/mpl-token-metadata";
import { lamports, publicKey } from "@metaplex-foundation/umi";
import { Connection, PublicKey } from "@solana/web3.js";
import { mkdirSync, writeFileSync } from "node:fs";

const RPC = process.env.BINS_MAINNET_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const TOKEN_METADATA = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

// Mints picked from public Magic Eden listings on 2026-11-08: 2021 and 2022 collections, several
// since migrated to pNFTs.
const NFTS: Record<string, string> = {
  "solpunks-2021": "2BpynQ3Z4o6t9AA2ZVUigDaMJnTYmTDdzB99wHCFdJre",
  "smb-2021": "HG7vN7qZn7KeYuE4GtX7nEgTpTn3H4CyV3PHLjuMgnb6",
  "degenerate-ape-2021": "DPe1v1bYFcwub4jET6Dv8KqmrUqtm3Lf1Df3sWidmtER",
  "thugbirdz-2021": "4tA71UWo1s9SnBnx3LVgif3ozGkWJXwmME1FejJ6tQXZ",
  "boryoku-dragonz-2021": "EjzvWuFDKWyU2TkoPHj259svLPPQh3gbuJHR1grhMNkd",
  "okay-bears-2022": "H6DA5aQZDtQRxYSxYvEt7KpKnPTm58VtGzMj8THmkW7W",
  claynosaurz: "8siaPCyDyVTTTxEhD164jywmsT5F4C8covyrzWJK5GTT",
  "mad-lads": "ShVwdrTmJ8K3BqEgmFdBUV5MQxa4PYETLrjZPqMK1q1",
};

const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, TOKEN_METADATA)[0];
const meta = (mint: PublicKey) => pda([Buffer.from("metadata"), TOKEN_METADATA.toBuffer(), mint.toBuffer()]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const connection = new Connection(RPC, "finalized");
  mkdirSync(new URL("../../fixtures/mainnet-nfts/", import.meta.url), { recursive: true });
  for (const [label, mintText] of Object.entries(NFTS)) {
    const mint = new PublicKey(mintText);
    const metadata = meta(mint);
    const edition = pda([Buffer.from("metadata"), TOKEN_METADATA.toBuffer(), mint.toBuffer(), Buffer.from("edition")]);
    const roles: Record<string, PublicKey> = { mint, metadata, edition };
    const metadataInfo = await connection.getAccountInfo(metadata);
    if (!metadataInfo) {
      console.log(label.padEnd(22), "skipped: no Token Metadata account (not a Token Metadata NFT)");
      continue;
    }
    const decoded = deserializeMetadata({
      publicKey: publicKey(metadata.toBase58()),
      owner: publicKey(metadataInfo.owner.toBase58()),
      lamports: lamports(metadataInfo.lamports),
      executable: metadataInfo.executable,
      data: metadataInfo.data,
    });
    const collection = decoded.collection.__option === "Some" ? decoded.collection.value : null;
    if (collection?.verified) roles.collection_metadata = meta(new PublicKey(collection.key));

    const addresses = Object.values(roles);
    const { context, value } = await connection.getMultipleAccountsInfoAndContext(addresses, "finalized");
    const accounts: Record<string, unknown> = {};
    Object.keys(roles).forEach((role, i) => {
      const info = value[i];
      if (!info) throw new Error(`${label}: ${role} ${addresses[i].toBase58()} not found`);
      accounts[role] = {
        address: addresses[i].toBase58(),
        owner: info.owner.toBase58(),
        lamports: info.lamports,
        executable: info.executable,
        data: Buffer.from(info.data).toString("base64"),
      };
    });
    const standard = decoded.tokenStandard.__option === "Some" ? TokenStandard[decoded.tokenStandard.value] : "none recorded";
    const ruleSet =
      decoded.programmableConfig.__option === "Some" && decoded.programmableConfig.value.ruleSet.__option === "Some"
        ? decoded.programmableConfig.value.ruleSet.value
        : null;
    const record = {
      label,
      mint: mint.toBase58(),
      fetchedFrom: RPC,
      slot: context.slot,
      fetchedAt: new Date().toISOString(),
      summary: {
        name: decoded.name,
        tokenStandard: standard,
        metadataBytes: metadataInfo.data.length,
        collection: collection ? `${collection.key} (verified: ${collection.verified})` : null,
        ruleSet,
      },
      accounts,
    };
    writeFileSync(new URL(`../../fixtures/mainnet-nfts/${label}.json`, import.meta.url), JSON.stringify(record, null, 2) + "\n");
    console.log(label.padEnd(22), JSON.stringify(record.summary), Object.keys(accounts).join(","));
    await sleep(1500); // stay under the public RPC's rate limit
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
