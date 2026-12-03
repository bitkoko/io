// Racing transactions on a real validator (spec §7 item 5). Competing transactions are signed
// first and then sent at the same moment, skipping preflight, so they reach the leader together
// and usually land in one slot. Solana runs transactions that write the same account one after
// another; these races show that whichever order the leader picks, exactly the right number win
// and the accounting still holds. Every loser must leave its source untouched.
//
//   Race A: the same Core intake sent twice.            Exactly one wins.
//   Race B: three intakes (Core, NFT, SPL) of 4 each,    Exactly two win; the third fails with
//           with 9 left in the budget.                   BudgetExhausted and burns nothing.
//   Race C: an intake of the last unit against the      Either order is valid; the cost always
//           admin's close.                               equals the supply left.
//   Race D: two redemptions by one holder, to two        Exactly one wins; one burn, one delivery.
//           recipients.
//
//   BINS_KEYPAIR=<local key> npm run race    (scripts/localnet-race.sh starts the validator)
//
// Local validator only: refuses any RPC URL that is not 127.0.0.1 or localhost.

import { create, mplCore } from "@metaplex-foundation/mpl-core";
import { createNft, mplTokenMetadata } from "@metaplex-foundation/mpl-token-metadata";
import { createSignerFromKeypair, keypairIdentity, percentAmount, publicKey as umiPublicKey } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { fromWeb3JsKeypair, toWeb3JsInstruction } from "@metaplex-foundation/umi-web3js-adapters";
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
  getMint,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { BinAddresses, BinsClient, MAINNET_GENESIS_HASH, PROGRAM_ID, sendIxs, throttledConnection } from "../src/bins.js";
import { resolveDeployment } from "../src/node.js";

const RPC_URL = process.env.BINS_RPC_URL ?? "http://127.0.0.1:8899";
const COST = 10;
const JUNK_TOKENS = 1_000_000n;
const ROUND = Number(process.env.ROUND ?? 1);
const ERRORS: Record<number, string> = Object.fromEntries(
  JSON.parse(readFileSync(new URL("../../idl/bitkoko_bins.json", import.meta.url), "utf8")).errors.map(
    (e: { code: number; name: string }) => [e.code, e.name],
  ),
);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
function check(condition: boolean, message: string) {
  if (!condition) fail(message);
  console.log(`  ok  ${message}`);
}

interface Contender {
  label: string;
  ixs: TransactionInstruction[];
  signers: Keypair[];
}
interface Result {
  label: string;
  signature: string;
  slot: number;
  ok: boolean;
  error: string | null;
}

async function main() {
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(RPC_URL)) fail("Local validator only.");
  const keypairPath = process.env.BINS_KEYPAIR ?? fail("Set BINS_KEYPAIR to a local keypair file.");
  if (resolve(keypairPath) === resolve(homedir(), ".config/solana/id.json")) fail("Refusing ~/.config/solana/id.json.");
  const connection = throttledConnection(RPC_URL, 0);
  const genesis = await connection.getGenesisHash();
  if (genesis === MAINNET_GENESIS_HASH) fail("Refusing to run on mainnet.");
  const deployment = await resolveDeployment(connection).catch((e: Error) => fail(e.message));
  const upgraderPath = process.env.BINS_UPGRADE_KEYPAIR ?? fail("Set BINS_UPGRADE_KEYPAIR to the program's upgrade authority key.");
  if (resolve(upgraderPath) === resolve(homedir(), ".config/solana/id.json")) fail("Refusing ~/.config/solana/id.json.");
  const upgrader = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(upgraderPath, "utf8"))));
  if (!(await connection.getAccountInfo(PROGRAM_ID))?.executable) fail(`The program is not loaded at ${PROGRAM_ID.toBase58()}.`);
  const config = new BinAddresses(PROGRAM_ID, PublicKey.default).config;
  if (await connection.getAccountInfo(config)) fail("This validator already has a Bin; start a fresh one (scripts/localnet-race.sh).");

  const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keypairPath, "utf8"))));
  const alice = Keypair.generate();
  const bob = Keypair.generate();
  const races: Record<string, Result[]> = {};

  // Sends every contender at once and waits until each has landed or failed.
  const race = async (name: string, contenders: Contender[]): Promise<Result[]> => {
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    const raw = contenders.map((c, i) => {
      // A distinct compute limit per contender keeps otherwise identical transactions distinct.
      const tx = new Transaction({ feePayer: c.signers[0].publicKey, blockhash, lastValidBlockHeight }).add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 + i }),
        ...c.ixs,
      );
      tx.sign(...c.signers);
      return tx.serialize();
    });
    // Each round starts the sends in a different rotation, so different contenders go out first.
    const signatures: string[] = new Array(raw.length);
    await Promise.all(
      raw.map((_, k) => {
        const i = (k + ROUND - 1) % raw.length;
        return connection.sendRawTransaction(raw[i], { skipPreflight: true }).then((sig) => (signatures[i] = sig));
      }),
    );
    for (;;) {
      const statuses = (await connection.getSignatureStatuses(signatures)).value;
      if (statuses.every((s) => s && (s.err || s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized"))) break;
      if ((await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) fail(`${name}: a contender expired`);
      await sleep(200);
    }
    const results = await Promise.all(
      signatures.map(async (signature, i) => {
        let tx = null;
        while (!tx) {
          tx = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
          if (!tx) await sleep(200);
        }
        const err = tx.meta?.err as { InstructionError?: [number, { Custom?: number } | string] } | null;
        let error: string | null = null;
        if (err) {
          const detail = err.InstructionError?.[1];
          const code = typeof detail === "object" ? detail?.Custom : undefined;
          error = code !== undefined && ERRORS[code] ? ERRORS[code] : JSON.stringify(err);
          const log = tx.meta?.logMessages?.find((l) => /already in use|insufficient|Error/i.test(l));
          if (log && !(code !== undefined && ERRORS[code])) error += ` (${log.trim()})`;
        }
        return { label: contenders[i].label, signature, slot: tx.slot, ok: !err, error };
      }),
    );
    const slots = new Set(results.map((r) => r.slot));
    console.log(`\n${name}: ${results.length} sent, landed in ${slots.size === 1 ? "one slot" : `${slots.size} slots`} (${[...slots].join(", ")})`);
    for (const r of results) console.log(`  ${r.ok ? "WON " : "LOST"} ${r.label.padEnd(30)} slot ${r.slot}${r.error ? `  ${r.error}` : ""}`);
    races[name] = results;
    return results;
  };

  // ---- Setup: a Bin with cost 10, two funded users, junk and permits --------------------------
  const umi = createUmi(RPC_URL).use(mplCore()).use(mplTokenMetadata()).use(keypairIdentity(fromWeb3JsKeypair(admin)));
  const coreAsset = async (owner: PublicKey, name: string) => {
    const asset = Keypair.generate();
    const ixs = create(umi, {
      asset: createSignerFromKeypair(umi, fromWeb3JsKeypair(asset)),
      payer: createSignerFromKeypair(umi, fromWeb3JsKeypair(admin)),
      name,
      uri: `https://example.invalid/${name}.json`,
      owner: umiPublicKey(owner.toBase58()),
    })
      .getInstructions()
      .map(toWeb3JsInstruction);
    await sendIxs(connection, ixs, [admin, asset]);
    return asset.publicKey;
  };
  const nft = async (owner: PublicKey, name: string) => {
    const mint = Keypair.generate();
    const builder = createNft(umi, {
      mint: createSignerFromKeypair(umi, fromWeb3JsKeypair(mint)),
      name,
      uri: `https://example.invalid/${name}.json`,
      sellerFeeBasisPoints: percentAmount(0, 2),
      tokenOwner: umiPublicKey(owner.toBase58()),
    });
    await sendIxs(connection, builder.getInstructions().map(toWeb3JsInstruction), [admin, mint]);
    return mint.publicKey;
  };
  const tokens = async (owner: PublicKey) => {
    const mint = Keypair.generate();
    const account = getAssociatedTokenAddressSync(mint.publicKey, owner);
    await sendIxs(
      connection,
      [
        SystemProgram.createAccount({
          fromPubkey: admin.publicKey,
          newAccountPubkey: mint.publicKey,
          lamports: await getMinimumBalanceForRentExemptMint(connection),
          space: MINT_SIZE,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeMint2Instruction(mint.publicKey, 6, admin.publicKey, null),
        createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, account, owner, mint.publicKey),
        createMintToInstruction(mint.publicKey, account, admin.publicKey, JUNK_TOKENS),
      ],
      [admin, mint],
    );
    return mint.publicKey;
  };
  const ownerOf = async (asset: PublicKey) => {
    const data = (await connection.getAccountInfo(asset))?.data;
    return data && data.length > 33 ? new PublicKey(data.subarray(1, 33)) : null; // Core AssetV1: key, owner
  };
  const supplyOf = async (mint: PublicKey) => (await getMint(connection, mint, "confirmed")).supply;
  const rewardsOf = async (owner: PublicKey) => {
    const info = await connection.getAccountInfo(getAssociatedTokenAddressSync(mint, owner));
    return info ? Number((await connection.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, owner))).value.amount) : 0;
  };

  const binAsset = await coreAsset(admin.publicKey, "race-bin");
  const rewardMint = Keypair.generate();
  const at = new BinAddresses(PROGRAM_ID, binAsset);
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
  );
  const mint = rewardMint.publicKey;
  const bins = new BinsClient(connection, binAsset, mint, deployment);
  const terms = Array.from(sha256(new TextEncoder().encode("Bitkoko Bins race test. Local validator only.")));
  const now = (await connection.getBlockTime(await connection.getSlot("confirmed"))) ?? fail("no block time");
  await bins.initConfig(upgrader, admin.publicKey);
  await bins.activate(admin, COST, terms, now + 3_600);
  await sendIxs(
    connection,
    [alice, bob].map((u) => SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: u.publicKey, lamports: LAMPORTS_PER_SOL })),
    [admin],
  );

  const dup = await coreAsset(alice.publicKey, "race-a-dup");
  const bCore = await coreAsset(bob.publicKey, "race-b-core");
  const bNft = await nft(alice.publicKey, "race-b-nft");
  const bTokens = await tokens(bob.publicKey);
  const last = await coreAsset(alice.publicKey, "race-c-last");
  const deadline = now + 3_000;
  await bins.createPermit(admin, dup, alice.publicKey, 1, deadline, terms);
  await bins.createPermit(admin, bCore, bob.publicKey, 4, deadline, terms);
  await bins.createPermit(admin, bNft, alice.publicKey, 4, deadline, terms);
  await bins.createTokenPermit(admin, bTokens, bob.publicKey, JUNK_TOKENS, 4, deadline, terms);
  await bins.createPermit(admin, last, alice.publicKey, 1, deadline, terms);
  console.log(`setup: Bin ${binAsset.toBase58()}, cost ${COST}, alice ${alice.publicKey.toBase58()}, bob ${bob.publicKey.toBase58()}`);

  const accounting = async (label: string) => {
    const c = await bins.campaign();
    const reserve = Number((await connection.getTokenAccountBalance(at.reserve(mint))).value.amount);
    if ("active" in c.status) {
      check(c.unallocated.toNumber() + c.paid.toNumber() === c.budget.toNumber(), `${label}: B = U + P`);
      check(reserve >= c.unallocated.toNumber(), `${label}: reserve >= U`);
    }
    return c;
  };

  // ---- Race A: the same intake twice ------------------------------------------------------------
  const a = await race("Race A, the same Core intake twice", [
    { label: "alice retires dup (1)", ixs: [await bins.retireIx(alice.publicKey, dup)], signers: [alice] },
    { label: "alice retires dup (2)", ixs: [await bins.retireIx(alice.publicKey, dup)], signers: [alice] },
  ]);
  check(a.filter((r) => r.ok).length === 1, "A: exactly one intake won");
  check((await ownerOf(dup)) === null, "A: the asset is burned");
  check((await rewardsOf(alice.publicKey)) === 1, "A: alice was paid once (1)");
  const afterA = await accounting("A");
  check(afterA.paid.toNumber() === 1 && (await bins.bin()).receiptCount.toNumber() === 1, "A: P = 1, one receipt");

  // ---- Race B: three intakes for two rewards' worth of budget ----------------------------------
  const b = await race("Race B, three intakes of 4 with 9 left", [
    { label: "bob retires a Core asset", ixs: [await bins.retireIx(bob.publicKey, bCore)], signers: [bob] },
    { label: "alice retires an NFT", ixs: [await bins.retireNftIx(alice.publicKey, bNft)], signers: [alice] },
    { label: "bob retires SPL tokens", ixs: [await bins.retireTokensIx(bob.publicKey, bTokens)], signers: [bob] },
  ]);
  check(b.filter((r) => r.ok).length === 2, "B: exactly two intakes won");
  const loserB = b.find((r) => !r.ok)!;
  check(loserB.error === "BudgetExhausted", `B: the third failed with BudgetExhausted (${loserB.error})`);
  const bOutcome = {
    core: (await ownerOf(bCore))?.equals(bob.publicKey) ?? false,
    nft: (await supplyOf(bNft)) === 1n,
    tokens: (await supplyOf(bTokens)) === JUNK_TOKENS,
  };
  const intact = [bOutcome.core, bOutcome.nft, bOutcome.tokens];
  check(intact.filter(Boolean).length === 1 && intact[b.indexOf(loserB)], "B: only the loser's source is intact; the winners' are burned");
  const afterB = await accounting("B");
  check(afterB.unallocated.toNumber() === 1 && afterB.paid.toNumber() === 9, "B: U = 1, P = 9");
  check((await rewardsOf(alice.publicKey)) + (await rewardsOf(bob.publicKey)) === 9, "B: holders hold exactly P");

  // ---- Race C: the last unit against the close ---------------------------------------------------
  const c = await race("Race C, the last unit against the close", [
    { label: "alice retires the last asset", ixs: [await bins.retireIx(alice.publicKey, last)], signers: [alice] },
    { label: "admin closes the campaign", ixs: [await bins.closeIx(admin.publicKey, admin.publicKey)], signers: [admin] },
  ]);
  const [intake, close] = c;
  check(close.ok, "C: the close succeeded");
  const afterC = await bins.campaign();
  const binC = await bins.bin();
  const supplyC = Number(await supplyOf(mint));
  check("closed" in afterC.status, "C: the campaign is closed");
  if (intake.ok) {
    check(afterC.paid.toNumber() === 10 && afterC.burnedAtClose.toNumber() === 0, "C: the intake went first: P = 10, nothing burned at close");
    check((await ownerOf(last)) === null, "C: the asset is burned");
  } else {
    check(intake.error === "CampaignNotActive", `C: the close went first; the intake failed with CampaignNotActive (${intake.error})`);
    check(afterC.paid.toNumber() === 9 && afterC.burnedAtClose.toNumber() === 1, "C: P = 9, 1 burned at close");
    check((await ownerOf(last))?.equals(alice.publicKey) ?? false, "C: the asset is intact and still alice's");
  }
  check(binC.cost.toNumber() === supplyC && supplyC === afterC.paid.toNumber(), `C: cost = supply left = P (${supplyC})`);

  // ---- Race D: two redemptions -------------------------------------------------------------------
  const bobTokens = await rewardsOf(bob.publicKey);
  if (bobTokens > 0) {
    await sendIxs(
      connection,
      [createTransferInstruction(getAssociatedTokenAddressSync(mint, bob.publicKey), getAssociatedTokenAddressSync(mint, alice.publicKey), bob.publicKey, bobTokens)],
      [bob],
    );
  }
  check((await rewardsOf(alice.publicKey)) === binC.cost.toNumber(), "D: alice holds exactly the cost");
  // §4.6: both redemptions carry the quote alice approved as their limit.
  const quote = await bins.redemptionQuote();
  const limit = quote.tokensRequiredNow ?? fail(`D: no redemption quote: ${quote.reason}`);
  check(limit === BigInt(binC.cost.toNumber()), `D: the quote is the cost (${limit})`);
  const d = await race("Race D, two redemptions by one holder", [
    { label: "alice redeems to herself", ixs: [await bins.redeemIx(alice.publicKey, alice.publicKey, limit)], signers: [alice] },
    { label: "alice redeems to bob", ixs: [await bins.redeemIx(alice.publicKey, bob.publicKey, limit)], signers: [alice] },
  ]);
  check(d.filter((r) => r.ok).length === 1, "D: exactly one redemption won");
  const winner = d[0].ok ? alice.publicKey : bob.publicKey;
  check((await ownerOf(binAsset))?.equals(winner) ?? false, "D: the Bin went to the winner's recipient");
  check("redeemed" in (await bins.bin()).status, "D: the Bin is redeemed");
  check((await supplyOf(mint)) === 0n && (await rewardsOf(alice.publicKey)) === 0, "D: one burn of the whole cost; supply 0");
  const redemption = await (await bins.accounts()).redemptionReceipt.fetch(at.redemption);
  check(redemption.recipient.equals(winner), "D: the redemption receipt names the winner's recipient");

  const runsDir = new URL("../../runs/", import.meta.url);
  mkdirSync(runsDir, { recursive: true });
  const file = new URL(`race-localnet-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, runsDir);
  const sameSlot = Object.fromEntries(Object.entries(races).map(([k, rs]) => [k, new Set(rs.map((r) => r.slot)).size === 1]));
  writeFileSync(
    file,
    JSON.stringify({ cluster: "localnet", round: ROUND, rpc: RPC_URL, genesisHash: genesis, programId: PROGRAM_ID.toBase58(), binAsset: binAsset.toBase58(), mint: mint.toBase58(), alice: alice.publicKey.toBase58(), bob: bob.publicKey.toBase58(), races, sameSlot, passed: true }, null, 2) + "\n",
  );
  console.log(`\nrun record: ${file.pathname}`);
  console.log(`PASS: all four races consistent; same slot: ${Object.values(sameSlot).filter(Boolean).length} of ${Object.keys(sameSlot).length}`);
}

main().catch((error) => {
  console.error(error);
  if (error?.logs) console.error(error.logs.join("\n"));
  process.exit(1);
});
