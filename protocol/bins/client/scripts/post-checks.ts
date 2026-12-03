// After a completed demo run, checks that the deployed program rejects what it must, for the
// right reason. Every check is a simulation or a read: nothing is sent, nothing changes, no fees.
//
//   BINS_KEYPAIR=<the deployment's admin key> BINS_RPC_URL=<url> npm run post-checks
//
// Reads the Bin and the demo users from ../target/demo-state-<cluster>-<program id prefix>.json.

import { mplCore, updateV1 } from "@metaplex-foundation/mpl-core";
import { createNoopSigner, publicKey as umiPublicKey, some } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { toWeb3JsInstruction } from "@metaplex-foundation/umi-web3js-adapters";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { BinsClient, MAINNET_GENESIS_HASH, PROGRAM_ID, sendIxs, throttledConnection } from "../src/bins.js";
import { resolveDeployment } from "../src/node.js";

const RPC_URL = process.env.BINS_RPC_URL ?? "http://127.0.0.1:8899";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function main() {
  const keypairPath = process.env.BINS_KEYPAIR ?? fail("Set BINS_KEYPAIR to the deployment's admin key.");
  if (resolve(keypairPath) === resolve(homedir(), ".config/solana/id.json")) fail("Refusing the mainnet default key.");
  const connection = throttledConnection(RPC_URL, RPC_URL.includes("127.0.0.1") ? 0 : 300);
  if ((await connection.getGenesisHash()) === MAINNET_GENESIS_HASH) fail("Refusing to run on mainnet.");
  const deployment = await resolveDeployment(connection).catch((e: Error) => fail(e.message));
  const cluster = RPC_URL.includes("devnet") ? "devnet" : "localnet";
  const state = JSON.parse(readFileSync(new URL(`../../target/demo-state-${cluster}-${PROGRAM_ID.toBase58().slice(0, 8)}.json`, import.meta.url), "utf8"));
  const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keypairPath, "utf8"))));
  const alice = new PublicKey(Keypair.fromSecretKey(Uint8Array.from(state.users.alice)).publicKey);
  const mallory = Keypair.generate().publicKey;
  const bins = new BinsClient(connection, new PublicKey(state.binAsset), new PublicKey(state.mint), deployment);
  if (!("redeemed" in (await bins.bin()).status)) fail("Run the demo to completion first: these checks expect a redeemed Bin.");

  const retiredJunk = new PublicKey(state.junk["junk-alice-core"]);
  const retiredNft = new PublicKey(state.junk["junk-alice-nft"]);
  const hour = Math.floor(Date.now() / 1000) + 3_600;
  const umi = createUmi(RPC_URL).use(mplCore());
  const adminNoop = createNoopSigner(umiPublicKey(admin.publicKey.toBase58()));
  const checks: { name: string; expect: string[]; ix: () => Promise<TransactionInstruction> }[] = [
    { name: "a second init_config", expect: ["already in use", "NotUpgradeAuthority"], ix: () => bins.initConfigIx(mallory, mallory) },
    { name: "revoke_permit by someone else", expect: ["NotAdmin"], ix: () => bins.revokePermitIx(mallory, bins.at.permit(retiredJunk)) },
    {
      name: "revoking a used permit",
      expect: ["PermitUsed"],
      ix: async () => bins.revokePermitIx(admin.publicKey, (await bins.latestPermit(retiredJunk)).address),
    },
    { name: "a second redemption", expect: ["already in use", "BinNotActive"], ix: () => bins.redeemIx(alice, alice, 2n ** 64n - 1n) },
    { name: "a second close", expect: ["BinNotActive", "CampaignNotActive"], ix: () => bins.closeIx(admin.publicKey, admin.publicKey) },
    { name: "returning a redeemed Bin", expect: ["BinNotActive"], ix: () => bins.returnUnclaimedIx(mallory, admin.publicKey) },
    {
      name: "a permit after redemption",
      expect: ["BinNotActive"],
      ix: () => bins.createPermitIx(admin.publicKey, Keypair.generate().publicKey, alice, 1, hour, Array(32).fill(0)),
    },
    { name: "retiring an already retired asset", expect: ["already in use", "BinNotActive"], ix: () => bins.retireIx(alice, retiredJunk, bins.at.permit(retiredJunk)) },
    { name: "set_pause by someone else", expect: ["NotAdmin"], ix: () => bins.setPauseIx(mallory, true) },
    {
      name: "retiring an already retired NFT",
      expect: ["AccountNotInitialized", "already in use", "BinNotActive"],
      ix: () => bins.retireNftIx(alice, retiredNft, { programmable: false, verifiedCollection: null }, bins.at.permit(retiredNft)),
    },
    {
      // D7: activation removed the Bin's update authority, so nobody can rewrite the artwork.
      name: "the admin renaming the vaulted artwork",
      expect: ["0x1a"], // Metaplex Core: InvalidAuthority
      ix: async () =>
        toWeb3JsInstruction(
          updateV1(umi, { asset: umiPublicKey(state.binAsset), authority: adminNoop, payer: adminNoop, newName: some("another artwork") })
            .getInstructions()[0],
        ),
    },
  ];

  let failures = 0;
  for (const check of checks) {
    // The admin pays so the fee payer exists; signatures are not verified in a simulation.
    const { blockhash } = await connection.getLatestBlockhash("confirmed");
    const message = new TransactionMessage({ payerKey: admin.publicKey, recentBlockhash: blockhash, instructions: [await check.ix()] });
    const { value } = await connection.simulateTransaction(new VersionedTransaction(message.compileToV0Message()), {
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
    });
    const logs = (value.logs ?? []).join("\n");
    const passed = value.err !== null && check.expect.some((code) => logs.includes(code));
    console.log(`${passed ? "PASS" : "FAIL"}  rejects ${check.name}`);
    if (!passed) {
      console.log(`  error: ${JSON.stringify(value.err)}\n${logs}`);
      failures += 1;
    }
  }
  // D7, read from the chain: the Bin asset has no update authority (Core AssetV1: key, owner, then
  // the update authority's tag, 0 for none).
  const binData = (await connection.getAccountInfo(new PublicKey(state.binAsset)))?.data;
  const noAuthority = binData?.[33] === 0;
  console.log(`${noAuthority ? "PASS" : "FAIL"}  the Bin asset has no update authority`);
  if (!noAuthority) failures += 1;

  // The client's permit lookup (review 5u, F3): statuses read from the program's accounts, and an
  // address funded with lamports is not a permit. The funding is sent on a local validator only.
  const clientChecks: [string, () => Promise<boolean>][] = [
    ["the client reports a used permit as used", async () => {
      const latest = await bins.latestPermit(retiredJunk);
      return latest.status === "used" && latest.revision === 0;
    }],
    ["the client reports no permit as absent", async () => (await bins.latestPermit(Keypair.generate().publicKey)).status === "absent"],
    ["the client refuses to build an intake on a used permit", async () =>
      bins.retireIx(alice, retiredJunk).then(() => false, (e: Error) => e.message.includes("is used"))],
  ];
  if (cluster === "localnet") {
    clientChecks.push(["lamports at the next revision's address make no permit", async () => {
      const spoof = bins.at.permit(retiredJunk, 1);
      await sendIxs(connection, [SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: spoof, lamports: 1_000_000 })], [admin]);
      const latest = await bins.latestPermit(retiredJunk);
      return (await connection.getAccountInfo(spoof)) !== null && latest.revision === 0 && latest.status === "used";
    }]);
  }
  for (const [name, run] of clientChecks) {
    const passed = await run().catch(() => false);
    console.log(`${passed ? "PASS" : "FAIL"}  ${name}`);
    if (!passed) failures += 1;
  }
  const total = checks.length + 1 + clientChecks.length;
  if (failures > 0) fail(`${failures} of ${total} checks failed.`);
  console.log(`All ${total} checks passed on ${cluster}.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
