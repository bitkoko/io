// Seeds a local validator for the web app (scripts/localnet-ui.sh starts both):
//   - initializes the deployment, vaults a test Bin and opens its campaign (cost 100);
//   - gives the app's local test wallet five permitted junk sources: a Core asset whose signer
//     holds SOL, an NFT, a pNFT, SPL tokens, and a Core asset whose permit is then revoked;
//   - "bob" retires a Core asset the way a browser wallet would (a `TransactionSigner`, the exact
//     permit he previewed) and passes his reward tokens to the test wallet, so the Bin's history
//     starts with a receipt and the test wallet can later redeem;
//   - checks what the app relies on: the permit list, the history check and the fee and rent
//     preview against what the chain then charged;
//   - writes the app's settings to <repo>/.env.development.local (git-ignored, dev mode only).
//
//   BINS_KEYPAIR=<admin> BINS_UPGRADE_KEYPAIR=<upgrade authority> npm run ui-seed            # seed
//   BINS_KEYPAIR=<admin> npm run ui-seed -- close                                            # admin closes now
//
// BINS_SEED_SCENARIO=unclaimed seeds the state of spec §4.9 instead: the admin closes the campaign
// and bob sends his tokens back to the reserve, so nothing is outstanding and the app offers to
// return the artwork to its recovery recipient.
//
// BINS_SEED_BIN=sealed makes the Bin a piece of a sealed collection (the migrated-artwork profile: locked name, link
// and traits, collection royalties with no rule set, the collection held by nobody) instead of a bare Core asset.
//
// BINS_ART_BASE_URL (for example http://localhost:8090, where the app is served) points the assets at the
// generated test art in public/test-art (npm run test-art); without it they point at a placeholder that
// resolves nowhere, and the app shows a letter instead of a picture.
//
// Local validator only. The test wallet's key is generated here and is worth nothing elsewhere.

import { sha256 } from "@noble/hashes/sha256";
import {
  AuthorityType,
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  createSetAuthorityInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  getMinimumBalanceForRentExemptMint,
} from "@solana/spl-token";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { assetSignerAddress } from "../src/assetSigner.js";
import { BinAddresses, BinsClient, PROGRAM_ID, isLocalEndpoint, sendIxs, throttledConnection, type TransactionSigner } from "../src/bins.js";
import { localDeployment } from "../src/node.js";
import { describeSource, tokenBalance } from "../src/view.js";
import { artUrisFromEnv, junkMaker } from "./junk.js";

const RPC_URL = process.env.BINS_RPC_URL ?? "http://127.0.0.1:8899";
const COST = 100;
const TERMS = "Bitkoko Bins local test. Test assets only. Reward tokens are redemption power, not ownership.";
const CLOSE_AFTER_SECONDS = Number(process.env.BINS_CLOSE_AFTER_SECONDS ?? 150);
const JUNK_TOKENS = 1_000_000_000n; // 1,000 tokens at 6 decimals
const SIGNER_SOL = 0.01 * LAMPORTS_PER_SOL;
const UNCLAIMED = process.env.BINS_SEED_SCENARIO === "unclaimed";
const SEALED_BIN = process.env.BINS_SEED_BIN === "sealed";
const STATE_FILE = new URL("../../target/ui-seed.json", import.meta.url);
const ENV_FILE = new URL("../../../../.env.development.local", import.meta.url);

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
function check(name: string, ok: boolean, detail = "") {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) fail(name);
}
const keypairFrom = (path: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));

async function main() {
  if (!isLocalEndpoint(RPC_URL)) fail("Local validator only.");
  const connection = throttledConnection(RPC_URL, 0);
  const deployment = await localDeployment(connection).catch((e: Error) => fail(e.message));
  const admin = keypairFrom(process.env.BINS_KEYPAIR ?? fail("Set BINS_KEYPAIR to the admin key."));

  if (process.argv[2] === "close") {
    const bins = (await BinsClient.open(connection, deployment)) ?? fail("No Bin yet: seed first.");
    const signature = await bins.close(admin, (await bins.bin()).recovery);
    console.log(`campaign closed by the admin: ${signature}; cost ${(await bins.bin()).cost}`);
    return;
  }

  if (await connection.getAccountInfo(new BinAddresses(PROGRAM_ID, PublicKey.default).config)) {
    fail("This validator is already seeded; start a fresh one (scripts/localnet-ui.sh).");
  }
  const upgrader = keypairFrom(process.env.BINS_UPGRADE_KEYPAIR ?? fail("Set BINS_UPGRADE_KEYPAIR to the upgrade authority key."));
  const [tester, bob] = [Keypair.generate(), Keypair.generate()];
  const step = (label: string, signature: string) => console.log(`${label.padEnd(40)} ${signature}`);

  // Junk is built with the Metaplex SDKs (scripts/junk.ts). The admin creates everything.
  const junk = junkMaker(RPC_URL, connection, admin, step, artUrisFromEnv());
  const { coreAsset, metadataNft, sealedCoreAsset } = junk;

  // The Bin, the reward mint (spec §3) and activation. The admin, the depositor, is the recovery recipient.
  const binAsset = SEALED_BIN ? await sealedCoreAsset(admin.publicKey, "Local test Bin") : await coreAsset(admin.publicKey, "Local test Bin");
  const at = new BinAddresses(PROGRAM_ID, binAsset);
  const rewardMint = Keypair.generate();
  step(
    "reward mint, reserve, no authority",
    await sendIxs(
      connection,
      [
        SystemProgram.createAccount({
          fromPubkey: admin.publicKey,
          newAccountPubkey: rewardMint.publicKey,
          lamports: await getMinimumBalanceForRentExemptMint(connection),
          space: MINT_SIZE,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeMint2Instruction(rewardMint.publicKey, 0, admin.publicKey, null),
        createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, at.reserve(rewardMint.publicKey), at.campaign, rewardMint.publicKey),
        createMintToInstruction(rewardMint.publicKey, at.reserve(rewardMint.publicKey), admin.publicKey, COST),
        createSetAuthorityInstruction(rewardMint.publicKey, admin.publicKey, AuthorityType.MintTokens, null),
      ],
      [admin, rewardMint],
    ),
  );
  const bins = new BinsClient(connection, binAsset, rewardMint.publicKey, deployment);
  const now = (await connection.getBlockTime(await connection.getSlot("confirmed"))) ?? fail("no block time");
  const terms = Array.from(sha256(new TextEncoder().encode(TERMS)));
  step("init_config", await bins.initConfig(upgrader, admin.publicKey));
  step("activate_bin", await bins.activate(admin, COST, terms, now + CLOSE_AFTER_SECONDS));

  step(
    "fund the test wallet and bob",
    await sendIxs(
      connection,
      [tester, bob].map((to) => SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: to.publicKey, lamports: 2 * LAMPORTS_PER_SOL })),
      [admin],
    ),
  );

  // The test wallet's sources and permits.
  const deadline = now + 86_400;
  const core = await coreAsset(tester.publicKey, "Dead Core asset");
  const nft = await metadataNft(tester.publicKey, "Dead NFT", false);
  const pnft = await metadataNft(tester.publicKey, "Dead pNFT", true);
  const junkMint = { publicKey: await junk.splTokens(tester.publicKey, JUNK_TOKENS) };
  const withdrawn = await coreAsset(tester.publicKey, "Withdrawn offer");
  step("SOL into the Core asset's signer", await sendIxs(connection, [SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: assetSignerAddress(core), lamports: SIGNER_SOL })], [admin]));
  step("permit: Core asset, 20", await bins.createPermit(admin, core, tester.publicKey, 20, deadline, terms));
  step("permit: NFT, 15", await bins.createPermit(admin, nft, tester.publicKey, 15, deadline, terms));
  step("permit: pNFT, 20", await bins.createPermit(admin, pnft, tester.publicKey, 20, deadline, terms));
  step("permit: 1,000 tokens, 10", await bins.createTokenPermit(admin, junkMint.publicKey, tester.publicKey, JUNK_TOKENS, 10, deadline, terms));
  step("permit: withdrawn offer, 8", await bins.createPermit(admin, withdrawn, tester.publicKey, 8, deadline, terms));
  step("revoke the withdrawn offer", await bins.send([await bins.revokePermitIx(admin.publicKey, bins.at.permit(withdrawn))], [admin]));

  // Spare assets the test wallet owns with no offer: what the admin page is tried on.
  const spare = {
    core: (await coreAsset(tester.publicKey, "Spare Core asset")).toBase58(),
    nft: (await metadataNft(tester.publicKey, "Spare NFT", false)).toBase58(),
    tokens: (await junk.splTokens(tester.publicKey, 500_000_000n)).toBase58(), // 500 tokens at 6 decimals
  };

  // Bob retires through the wallet path, with the permit he previewed and the preview's estimate.
  const bobAsset = await coreAsset(bob.publicKey, "Bob's dead asset");
  step("permit: bob's asset, 5", await bins.createPermit(admin, bobAsset, bob.publicKey, 5, deadline, terms));
  const bobWallet: TransactionSigner = {
    publicKey: bob.publicKey,
    signTransaction: async (transaction: Transaction) => {
      transaction.partialSign(bob);
      return transaction;
    },
  };
  const previewed = await bins.latestPermit(bobAsset);
  check("bob's permit is valid", previewed.status === "valid" && previewed.permit?.reward.toNumber() === 5);
  const estimate = await bins.preview(await bins.retireIxs(bob.publicKey, bobAsset, { permit: previewed.address }), bob.publicKey);
  check("the preview says the intake would pass", estimate.ok, `fee ${estimate.fee}, other ${estimate.otherChange}`);
  const before = await connection.getBalance(bob.publicKey, "confirmed");
  let submitted = "";
  const signature = await bins.retire(bobWallet, bobAsset, { permit: previewed.address, progress: { onSubmitted: (s) => (submitted = s) } });
  step("bob retires through the wallet path", signature);
  const charged = (await connection.getBalance(bob.publicKey, "confirmed")) - before;
  check("the wallet path reported the submitted signature", submitted === signature);
  check("the preview matched what the chain charged", charged === estimate.otherChange - estimate.fee, `${charged} lamports`);
  const stale = await bins.preview(await bins.retireIxs(bob.publicKey, bobAsset, { permit: previewed.address }), bob.publicKey);
  check("a preview of the same intake now fails with the program's reason", !stale.ok && !!stale.error, stale.error);
  const bobTokens = getAssociatedTokenAddressSync(rewardMint.publicKey, bob.publicKey);
  if (UNCLAIMED) {
    step("the admin closes the campaign", await bins.close(admin, admin.publicKey));
    step("bob sends his 5 tokens back to the reserve", await sendIxs(connection, [createTransferInstruction(bobTokens, at.reserve(rewardMint.publicKey), bob.publicKey, 5)], [bob]));
  } else {
    const testerTokens = getAssociatedTokenAddressSync(rewardMint.publicKey, tester.publicKey);
    step(
      "bob passes his 5 tokens to the test wallet",
      await sendIxs(
        connection,
        [
          createAssociatedTokenAccountIdempotentInstruction(bob.publicKey, testerTokens, tester.publicKey, rewardMint.publicKey),
          createTransferInstruction(bobTokens, testerTokens, bob.publicKey, 5),
        ],
        [bob],
      ),
    );
  }

  // What the app reads.
  const opened = (await BinsClient.open(connection, deployment)) ?? fail("BinsClient.open found no Bin");
  check("the app finds the Bin from the config", opened.binAsset.equals(binAsset) && opened.mint.equals(rewardMint.publicKey));
  const mine = await opened.permitsFor(tester.publicKey);
  const statuses = mine.assets.map((p) => p.status).sort().join(",");
  check("the test wallet's permits", mine.assets.length === 4 && mine.tokens.length === 1 && statuses === "revoked,valid,valid,valid", statuses);
  const kinds = await Promise.all([core, nft, pnft].map((source) => describeSource(connection, source, "asset")));
  check("the sources read as a Core asset, an NFT and a pNFT", kinds.map((k) => k.kind).join() === "core,nft,nft" && kinds[2].kind === "nft" && kinds[2].programmable);
  check("bob's asset reads as retired", (await describeSource(connection, bobAsset, "asset")).kind === "retired");
  const history = await opened.history();
  check("the history has bob's receipt and verifies", history.receipts.length === 1 && history.verified && history.receipts[0].receipt.owner.equals(bob.publicKey));
  const quote = await opened.redemptionQuote();
  if (UNCLAIMED) {
    check("nothing is outstanding after the close, so no redemption is quoted", !quote.open && /recovery recipient/.test(quote.reason ?? ""), quote.reason);
  } else {
    check("the test wallet holds bob's 5 tokens", (await tokenBalance(connection, rewardMint.publicKey, tester.publicKey)) === 5n);
    check("no redemption quote while the campaign pays out", !quote.open && quote.tokensRequiredNow === null, quote.reason);
  }

  writeFileSync(
    STATE_FILE,
    JSON.stringify({ tester: tester.publicKey.toBase58(), bob: bob.publicKey.toBase58(), admin: admin.publicKey.toBase58(), binAsset: binAsset.toBase58(), mint: rewardMint.publicKey.toBase58(), spare }, null, 2) + "\n",
  );
  // Keep whatever else the file holds; replace only the Bins lines.
  const kept = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8").split("\n").filter((line) => line && !line.startsWith("VITE_BINS_")) : [];
  writeFileSync(
    ENV_FILE,
    [
      ...kept,
      `VITE_BINS_RPC_URL=${RPC_URL}`,
      `VITE_BINS_LOCAL_EXECUTABLE_HASH=${deployment.executableHash}`,
      `VITE_BINS_TEST_WALLET=${JSON.stringify(Array.from(tester.secretKey))}`,
      // The local admin's key, for the admin page: a throwaway on this machine's validator, like the tester's.
      `VITE_BINS_TEST_ADMIN_WALLET=${JSON.stringify(Array.from(admin.secretKey))}`,
    ].join("\n") + "\n",
  );
  console.log(`\nSeeded. Test wallet ${tester.publicKey.toBase58()}; anyone can close the campaign ${CLOSE_AFTER_SECONDS} s after activation.`);
  console.log(`App settings written to ${ENV_FILE.pathname}`);
}

main().catch((error) => {
  console.error(error);
  if (error?.logs) console.error(error.logs.join("\n"));
  process.exit(1);
});
