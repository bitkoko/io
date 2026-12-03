// Gives a wallet something to retire on a deployment that devnet-setup.ts (or localnet-ui.sh) set
// up: four test assets created by the admin and handed to the wallet (a Core asset whose own
// address holds 0.01 SOL, an NFT, a pNFT and 1,000 SPL tokens), each with an offer: a permit the
// admin signs for that one asset and that one owner. The wallet then retires them in the app.
//
//   BINS_KEYPAIR=<admin key> BINS_RPC_URL=https://api.devnet.solana.com \
//   npm run devnet-offers -- <the wallet's address> [--fund 0.05] [--days 7]
//
// --fund sends the wallet that much SOL for fees and rent (devnet only). The rewards are 20, 15,
// 20 and 10, so the four offers together take 65 of the Bin's 100 reward tokens: run it once per
// Bin, or for one wallet at a time with the budget in mind. Refuses mainnet. Never prints a key.
// At the end it simulates each intake as the wallet would send it (nothing is sent) and fails if the
// program would refuse any, so a problem on this cluster shows up before anyone signs.

import { LAMPORTS_PER_SOL, PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha256";
import { Keypair } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { assetSignerAddress } from "../src/assetSigner.js";
import { BinsClient, MAINNET_GENESIS_HASH, sendIxs, throttledConnection } from "../src/bins.js";
import { resolveDeployment } from "../src/node.js";
import { artUrisFromEnv, junkMaker } from "./junk.js";

const RPC_URL = process.env.BINS_RPC_URL ?? "";
const TERMS = "Bitkoko Bins devnet pilot. Test assets only. Reward tokens are redemption power, not ownership.";
const JUNK_TOKENS = 1_000_000_000n; // 1,000 tokens at 6 decimals
const SIGNER_SOL = 0.01 * LAMPORTS_PER_SOL;

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  if (!RPC_URL) fail("Set BINS_RPC_URL (for example https://api.devnet.solana.com).");
  const walletArg = process.argv.slice(2).find((a) => !a.startsWith("--") && ![arg("fund"), arg("days")].includes(a)) ?? fail("Pass the wallet's address.");
  let wallet: PublicKey;
  try {
    wallet = new PublicKey(walletArg);
  } catch {
    return fail(`${walletArg} is not a Solana address.`);
  }
  const keypairPath = process.env.BINS_KEYPAIR ?? fail("Set BINS_KEYPAIR to the admin key.");
  if (resolve(keypairPath) === resolve(homedir(), ".config/solana/id.json")) fail("Refusing ~/.config/solana/id.json.");
  const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keypairPath, "utf8"))));
  const days = Number(arg("days") ?? 7);
  const fund = Number(arg("fund") ?? 0);
  if (!(days > 0) || !(fund >= 0 && fund <= 1)) fail("--days must be above 0 and --fund between 0 and 1 SOL.");

  const connection = throttledConnection(RPC_URL, 300);
  if ((await connection.getGenesisHash()) === MAINNET_GENESIS_HASH) fail("Refusing to run on mainnet.");
  const deployment = await resolveDeployment(connection).catch((e: Error) => fail(e.message));
  const bins = (await BinsClient.open(connection, deployment)) ?? fail("This deployment has no Bin yet: run devnet-setup first.");
  const config = await bins.config();
  if (!config.admin.equals(admin.publicKey)) fail(`This deployment's admin is ${config.admin.toBase58()}, not BINS_KEYPAIR's key.`);
  const bin = await bins.bin();
  const campaign = await bins.campaign();
  if (!("active" in bin.status) || !("active" in campaign.status)) fail("The Bin or its campaign is not active: nothing can be offered.");
  if (campaign.unallocated.toNumber() < 65) fail(`Only ${campaign.unallocated.toString()} reward tokens are left to pay; these offers need 65.`);

  const step = (label: string, signature: string) => console.log(`${label.padEnd(40)} ${signature}`);
  const now = (await connection.getBlockTime(await connection.getSlot("confirmed"))) ?? fail("no block time");
  const deadline = now + Math.floor(days * 86_400);
  if (deadline <= now) fail("The offers' deadline must be in the future.");
  const terms = Array.from(sha256(new TextEncoder().encode(TERMS)));
  console.log(`offers for ${wallet.toBase58()} on Bin ${bins.binAsset.toBase58()}; they end ${new Date(deadline * 1000).toISOString()}`);

  if (fund > 0) {
    const lamports = Math.round(fund * LAMPORTS_PER_SOL);
    step(`send ${fund} SOL for fees and rent`, await sendIxs(connection, [SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: wallet, lamports })], [admin]));
  }

  const junk = junkMaker(RPC_URL, connection, admin, step, artUrisFromEnv());
  const core = await junk.coreAsset(wallet, "Dead Core asset");
  step("SOL into the Core asset's own address", await sendIxs(connection, [SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: assetSignerAddress(core), lamports: SIGNER_SOL })], [admin]));
  const nft = await junk.metadataNft(wallet, "Dead NFT", false);
  const pnft = await junk.metadataNft(wallet, "Dead pNFT", true);
  const tokens = await junk.splTokens(wallet, JUNK_TOKENS);

  step("offer: Core asset, 20", await bins.createPermit(admin, core, wallet, 20, deadline, terms));
  step("offer: NFT, 15", await bins.createPermit(admin, nft, wallet, 15, deadline, terms));
  step("offer: pNFT, 20", await bins.createPermit(admin, pnft, wallet, 20, deadline, terms));
  step("offer: 1,000 tokens, 10", await bins.createTokenPermit(admin, tokens, wallet, JUNK_TOKENS, 10, deadline, terms));

  // Dry run: the same simulation the app's review dialog shows. Each is run as `wallet` pays; nothing is signed.
  console.log("\nDry run (simulated, nothing is sent):");
  const dryRun = async (label: string, ixs: TransactionInstruction[]) => {
    const preview = await bins.preview(ixs, wallet);
    console.log(`  ${preview.ok ? "ok  " : "FAIL"} ${label}: ${preview.ok ? `fee ${preview.fee} lamports, other SOL ${preview.otherChange}` : preview.error}`);
    return preview.ok;
  };
  const dry = [
    await dryRun("Core asset", await bins.retireIxs(wallet, core, { permit: bins.at.permit(core) })),
    await dryRun("NFT", await bins.retireNftIxs(wallet, nft, undefined, bins.at.permit(nft))),
    await dryRun("pNFT", await bins.retireNftIxs(wallet, pnft, undefined, bins.at.permit(pnft))),
    await dryRun("tokens", [await bins.retireTokensIx(wallet, tokens, undefined, bins.at.tokenPermit(tokens, wallet))]),
  ];
  if (dry.includes(false)) fail("The program would refuse at least one of these intakes; see above.");

  const mine = await bins.permitsFor(wallet);
  console.log(`\nDone. The wallet now has ${mine.assets.length + mine.tokens.length} offers (${[...mine.assets, ...mine.tokens].filter((p) => p.status === "valid").length} valid). Open the app's Retire page.`);
}

main().catch((error) => {
  console.error(error);
  if (error?.logs) console.error(error.logs.join("\n"));
  process.exit(1);
});
