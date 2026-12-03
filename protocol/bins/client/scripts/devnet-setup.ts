// Sets up a devnet deployment for the web app: `init_config` by the program's upgrade authority
// (naming a separate admin), a test Bin vaulted by the admin and an open campaign. It leaves the Bin
// ACTIVE, unlike demo.ts, which redeems it. Then `devnet-offers.ts` gives a wallet something to retire.
//
//   BINS_KEYPAIR=<admin key> BINS_UPGRADE_KEYPAIR=<upgrade authority key> \
//   BINS_RPC_URL=https://api.devnet.solana.com npm run devnet-setup [-- --days 30] [--asset <Core asset>]
//
// `--asset` vaults a Core asset the admin already holds, such as a migrated piece of a sealed collection (amendment
// A4); without it, the script mints a bare test asset for the Bin.
//
// The client must support the deployment: its entry is in `SUPPORTED_DEPLOYMENTS` (src/bins.ts), with
// the executable hash of what is deployed. Resumable: the Bin and reward mint are saved to
// ../../target/devnet-setup-<program id prefix>.json as soon as they exist, and every step checks the
// chain first. Refuses mainnet and ~/.config/solana/id.json. Never prints a key.

import { createInitializeMint2Instruction, createMintToInstruction, createSetAuthorityInstruction, createAssociatedTokenAccountIdempotentInstruction, AuthorityType, MINT_SIZE, TOKEN_PROGRAM_ID, getMinimumBalanceForRentExemptMint } from "@solana/spl-token";
import { sha256 } from "@noble/hashes/sha256";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { BinAddresses, BinsClient, MAINNET_GENESIS_HASH, PROGRAM_ID, sendIxs, throttledConnection } from "../src/bins.js";
import { resolveDeployment } from "../src/node.js";
import { artUrisFromEnv, junkMaker } from "./junk.js";

const RPC_URL = process.env.BINS_RPC_URL ?? "";
const COST = 100;
const TERMS = "Bitkoko Bins devnet pilot. Test assets only. Reward tokens are redemption power, not ownership.";
const MAX_DAYS = 365;

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function keypairFrom(variable: string): Keypair {
  const path = process.env[variable] ?? fail(`Set ${variable} to a keypair file.`);
  if (resolve(path) === resolve(homedir(), ".config/solana/id.json")) fail("Refusing ~/.config/solana/id.json: it is the mainnet default key.");
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
}

async function main() {
  if (!RPC_URL) fail("Set BINS_RPC_URL (for example https://api.devnet.solana.com).");
  const connection = throttledConnection(RPC_URL, 300);
  if ((await connection.getGenesisHash()) === MAINNET_GENESIS_HASH) fail("Refusing to run on mainnet.");
  const deployment = await resolveDeployment(connection).catch((e: Error) => fail(e.message));
  const admin = keypairFrom("BINS_KEYPAIR");
  const upgrader = keypairFrom("BINS_UPGRADE_KEYPAIR");
  if (admin.publicKey.equals(upgrader.publicKey)) fail("The admin and the upgrade authority must be different keys (spec D8).");
  const days = Number(arg("days") ?? 30);
  if (!(days > 0 && days <= MAX_DAYS)) fail(`--days must be between 1 and ${MAX_DAYS}.`);

  const stateFile = new URL(`../../target/devnet-setup-${PROGRAM_ID.toBase58().slice(0, 8)}.json`, import.meta.url);
  const state: { binAsset?: string; mint?: string } = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
  const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n");
  const step = (label: string, signature: string) => console.log(`${label.padEnd(38)} ${signature}`);

  console.log(`deployment "${deployment.name}": program ${PROGRAM_ID.toBase58()}`);
  console.log(`admin ${admin.publicKey.toBase58()}, upgrade authority ${upgrader.publicKey.toBase58()}`);
  console.log(`admin balance ${(await connection.getBalance(admin.publicKey)) / LAMPORTS_PER_SOL} SOL, upgrade authority ${(await connection.getBalance(upgrader.publicKey)) / LAMPORTS_PER_SOL} SOL`);

  const existing = await BinsClient.open(connection, deployment);
  if (existing) {
    const config = await existing.config();
    if (!config.admin.equals(admin.publicKey)) fail(`This deployment's admin is ${config.admin.toBase58()}, not BINS_KEYPAIR's key.`);
    console.log(`Already set up: Bin ${existing.binAsset.toBase58()}, reward mint ${existing.mint.toBase58()}. Nothing to do.`);
    return;
  }

  // The Bin: a Core asset the admin owns, bare (spec §4.1) or a piece of a sealed collection (A4).
  const given = arg("asset");
  if (given && state.binAsset && state.binAsset !== given) fail(`This deployment's setup already chose the Bin ${state.binAsset}.`);
  if (given) {
    state.binAsset = new PublicKey(given).toBase58();
    save();
  }
  if (!state.binAsset) {
    const junk = junkMaker(RPC_URL, connection, admin, step, artUrisFromEnv());
    state.binAsset = (await junk.coreAsset(admin.publicKey, "Bitkoko test Bin")).toBase58();
    save();
  }
  const binAsset = new PublicKey(state.binAsset);
  const at = new BinAddresses(PROGRAM_ID, binAsset);

  // The reward mint (spec §3): 0 decimals, no freeze authority, C minted into the reserve, mint authority removed.
  if (!state.mint) {
    const mint = Keypair.generate();
    const reserve = at.reserve(mint.publicKey);
    const ixs = [
      SystemProgram.createAccount({
        fromPubkey: admin.publicKey,
        newAccountPubkey: mint.publicKey,
        lamports: await getMinimumBalanceForRentExemptMint(connection),
        space: MINT_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMint2Instruction(mint.publicKey, 0, admin.publicKey, null),
      createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, reserve, at.campaign, mint.publicKey),
      createMintToInstruction(mint.publicKey, reserve, admin.publicKey, COST),
      createSetAuthorityInstruction(mint.publicKey, admin.publicKey, AuthorityType.MintTokens, null),
    ];
    step("reward mint, reserve, no authority", await sendIxs(connection, ixs, [admin, mint]));
    state.mint = mint.publicKey.toBase58();
    save();
  }

  const bins = new BinsClient(connection, binAsset, new PublicKey(state.mint), deployment);
  if (!(await connection.getAccountInfo(at.config))) step("init_config (by the upgrade authority)", await bins.initConfig(upgrader, admin.publicKey));
  const now = (await connection.getBlockTime(await connection.getSlot("confirmed"))) ?? fail("no block time");
  const closeAfter = now + Math.floor(days * 86_400);
  const terms = Array.from(sha256(new TextEncoder().encode(TERMS)));
  // The admin, the depositor, is the recovery recipient (spec D9).
  step("activate_bin", await bins.activate(admin, COST, terms, closeAfter));

  const opened = (await BinsClient.open(connection, deployment)) ?? fail("The Bin did not appear after activation.");
  const campaign = await opened.campaign();
  console.log(`\nDone. Bin ${opened.binAsset.toBase58()}, reward mint ${opened.mint.toBase58()}, budget ${campaign.budget.toString()}.`);
  console.log(`Anyone can close the campaign after ${new Date(campaign.closeAfter.toNumber() * 1000).toISOString()}; the admin can at any time.`);
}

main().catch((error) => {
  console.error(error);
  if (error?.logs) console.error(error.logs.join("\n"));
  process.exit(1);
});
