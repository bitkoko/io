// One full pilot loop over RPC: a test Bin; four junk sources, one per intake method (a Core
// asset, a Token Metadata NFT, a pNFT and SPL tokens); the reward mint, activation, four intakes,
// close and redemption. Writes every signature to ../runs/<cluster>-<time>.json. Before its intake
// the Core asset's signer is given SOL, tokens and a Core asset of its own; the run checks that the
// client moved them all to the owner (spec §4.1).
//
//   BINS_KEYPAIR=<admin key> [BINS_UPGRADE_KEYPAIR=<upgrade authority key>] BINS_RPC_URL=<url> npm run demo
//
// BINS_KEYPAIR is the admin. A fresh run initializes the config, which only the program's upgrade
// authority can sign, naming the admin (D8 keeps them different keys): give its key as
// BINS_UPGRADE_KEYPAIR, as scripts/localnet-demo.sh does. Where the upgrade authority is a
// multisig, initialize through it first (scripts/squads-init) and the run resumes from there.
// The client works only against a supported deployment, or this checkout's build on a local
// validator (`resolveDeployment`).
//
// Refuses mainnet (by genesis hash) and the default key ~/.config/solana/id.json. The program
// must be deployed at the IDL's address. One deployment holds one Bin (spec §1), so the script is
// resumable: every key and address it creates is saved to ../target/demo-state-<cluster>-<program id prefix>.json as
// soon as it exists, and every step checks the chain first and is skipped if already done. If the
// config does not exist yet, the run starts fresh and ignores any old state file.

import { create, mplCore } from "@metaplex-foundation/mpl-core";
import { createNft, createProgrammableNft, mplTokenMetadata } from "@metaplex-foundation/mpl-token-metadata";
import {
  createSignerFromKeypair,
  keypairIdentity,
  percentAmount,
  publicKey as umiPublicKey,
} from "@metaplex-foundation/umi";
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
  createFreezeAccountInstruction,
  createSetAuthorityInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  getMinimumBalanceForRentExemptMint,
  getMint,
} from "@solana/spl-token";
import { Keypair, LAMPORTS_PER_SOL, Message, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  BinAddresses,
  BinsClient,
  MAINNET_GENESIS_HASH,
  PROGRAM_ID,
  sendIxs,
  throttledConnection,
  tokenMetadataAddresses,
} from "../src/bins.js";
import { resolveDeployment } from "../src/node.js";
import { assetSignerAddress, assetSignerHoldings } from "../src/assetSigner.js";

const RPC_URL = process.env.BINS_RPC_URL ?? "http://127.0.0.1:8899";
const COST = 100;
// 65 paid in total, so the close burns 35 and sets the Bin's cost to 65.
const JUNK = [
  { name: "junk-alice-core", owner: "alice", reward: 20, kind: "core" },
  { name: "junk-alice-nft", owner: "alice", reward: 15, kind: "nft" },
  { name: "junk-bob-pnft", owner: "bob", reward: 20, kind: "pnft" },
  { name: "junk-bob-tokens", owner: "bob", reward: 10, kind: "spl" },
] as const;
// Raw units of the SPL junk token (6 decimals): 1,000 tokens, all retired.
const JUNK_TOKENS = 1_000_000_000n;
// Put in the Core junk asset's signer before its intake; the client must move it all to alice.
const SIGNER_SOL = 0.01 * LAMPORTS_PER_SOL;
const SIGNER_TOKENS = 1_000n;
// Token accounts put in that signer. One fits in the intake transaction; BINS_SIGNER_TOKEN_ACCOUNTS=6
// does not, which exercises the client's path that empties the signer in transactions of their own.
const SIGNER_TOKEN_ACCOUNTS = Number(process.env.BINS_SIGNER_TOKEN_ACCOUNTS ?? 1);
const TERMS = "Bitkoko Bins devnet pilot. Test assets only. Reward tokens are redemption power, not ownership.";

interface State {
  binAsset?: string;
  mint?: string;
  users: Partial<Record<"alice" | "bob", number[]>>;
  junk: Record<string, string>;
  /** What was put in the Core junk asset's signer (spec §4.1), so the run can check it came out. */
  signerFill?: { tokenMints: string[]; innerAsset: string; planted: string; emptyFrozen: string };
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function main() {
  const keypairPath = process.env.BINS_KEYPAIR ?? fail("Set BINS_KEYPAIR to a devnet or local keypair file.");
  if (resolve(keypairPath) === resolve(homedir(), ".config/solana/id.json")) {
    fail("Refusing ~/.config/solana/id.json: it is the mainnet default key. Use a separate devnet key.");
  }
  const connection = throttledConnection(RPC_URL, RPC_URL.includes("127.0.0.1") ? 0 : 300);
  const genesis = await connection.getGenesisHash();
  if (genesis === MAINNET_GENESIS_HASH) fail("Refusing to run on mainnet.");
  const deployment = await resolveDeployment(connection).catch((e: Error) => fail(e.message));
  const cluster = RPC_URL.includes("devnet") ? "devnet" : "localnet";
  if (!(await connection.getAccountInfo(PROGRAM_ID))?.executable) {
    fail(`The program is not deployed at ${PROGRAM_ID.toBase58()} on ${RPC_URL}.`);
  }

  const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keypairPath, "utf8"))));
  const steps: { step: string; signature: string }[] = [];
  const record = (step: string, signature: string) => {
    steps.push({ step, signature });
    console.log(`${step.padEnd(34)} ${signature}`);
  };
  const skip = (step: string) => console.log(`${step.padEnd(34)} already done`);

  // Resume state, valid only while this deployment's config exists.
  const stateFile = new URL(`../../target/demo-state-${cluster}-${PROGRAM_ID.toBase58().slice(0, 8)}.json`, import.meta.url);
  const configAddress = new BinAddresses(PROGRAM_ID, PublicKey.default).config;
  const resuming = (await connection.getAccountInfo(configAddress)) !== null;
  const state: State = resuming && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { users: {}, junk: {} };
  const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n");
  save();
  console.log(`cluster ${cluster}, program ${PROGRAM_ID.toBase58()}, admin ${admin.publicKey.toBase58()}`);
  console.log(`admin balance ${(await connection.getBalance(admin.publicKey)) / LAMPORTS_PER_SOL} SOL; ${resuming ? "resuming" : "fresh start"}`);

  // Junk is built with the Metaplex SDKs and sent through sendIxs. The admin creates everything.
  const umi = createUmi(RPC_URL).use(mplCore()).use(mplTokenMetadata()).use(keypairIdentity(fromWeb3JsKeypair(admin)));
  const coreAsset = async (owner: PublicKey, name: string): Promise<PublicKey> => {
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
    record(`create ${name}`, await sendIxs(connection, ixs, [admin, asset]));
    return asset.publicKey;
  };

  // A one-of-one Token Metadata NFT or pNFT, minted straight to its owner.
  const metadataNft = async (owner: PublicKey, name: string, programmable: boolean): Promise<PublicKey> => {
    const mint = Keypair.generate();
    const input = {
      mint: createSignerFromKeypair(umi, fromWeb3JsKeypair(mint)),
      name,
      uri: `https://example.invalid/${name}.json`,
      sellerFeeBasisPoints: percentAmount(0, 2),
      tokenOwner: umiPublicKey(owner.toBase58()),
    };
    const builder = programmable ? createProgrammableNft(umi, input) : createNft(umi, input);
    record(`create ${name}`, await sendIxs(connection, builder.getInstructions().map(toWeb3JsInstruction), [admin, mint]));
    return mint.publicKey;
  };

  // A plain SPL junk token: 6 decimals, JUNK_TOKENS minted to the owner. The admin keeps the mint
  // authority: the program does not care, the permit fixes the amount.
  const junkTokens = async (owner: PublicKey, name: string): Promise<PublicKey> => {
    const mint = Keypair.generate();
    const ownerAccount = getAssociatedTokenAddressSync(mint.publicKey, owner);
    const ixs = [
      SystemProgram.createAccount({
        fromPubkey: admin.publicKey,
        newAccountPubkey: mint.publicKey,
        lamports: await getMinimumBalanceForRentExemptMint(connection),
        space: MINT_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMint2Instruction(mint.publicKey, 6, admin.publicKey, null),
      createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ownerAccount, owner, mint.publicKey),
      createMintToInstruction(mint.publicKey, ownerAccount, admin.publicKey, JUNK_TOKENS),
    ];
    record(`create ${name}`, await sendIxs(connection, ixs, [admin, mint]));
    return mint.publicKey;
  };

  const terms = Array.from(sha256(new TextEncoder().encode(TERMS)));
  if (resuming) {
    // Learn the Bin and mint from the chain, so a run whose state file was lost can still finish.
    const probe = new BinsClient(connection, PublicKey.default, PublicKey.default, deployment);
    const config = await probe.config();
    if (!config.admin.equals(admin.publicKey)) fail(`This deployment's admin is ${config.admin.toBase58()}, not this key.`);
    state.binAsset = (await (await probe.accounts()).bin.fetch(config.bin)).asset.toBase58();
    state.mint = config.rewardMint.toBase58();
    save();
  } else {
    state.binAsset = (await coreAsset(admin.publicKey, "bitkoko-test-bin")).toBase58();
    save();
    // Spec §3 setup in one transaction: 0 decimals, no freeze authority, C into the reserve, mint authority removed.
    const mint = Keypair.generate();
    const reserve = new BinAddresses(PROGRAM_ID, new PublicKey(state.binAsset)).reserve(mint.publicKey);
    const campaign = new BinAddresses(PROGRAM_ID, new PublicKey(state.binAsset)).campaign;
    const ixs = [
      SystemProgram.createAccount({
        fromPubkey: admin.publicKey,
        newAccountPubkey: mint.publicKey,
        lamports: await getMinimumBalanceForRentExemptMint(connection),
        space: MINT_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMint2Instruction(mint.publicKey, 0, admin.publicKey, null),
      createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, reserve, campaign, mint.publicKey),
      createMintToInstruction(mint.publicKey, reserve, admin.publicKey, COST),
      createSetAuthorityInstruction(mint.publicKey, admin.publicKey, AuthorityType.MintTokens, null),
    ];
    record("reward mint, reserve, no authority", await sendIxs(connection, ixs, [admin, mint]));
    state.mint = mint.publicKey.toBase58();
    save();
  }

  const binAsset = new PublicKey(state.binAsset);
  const mint = new PublicKey(state.mint);
  const bins = new BinsClient(connection, binAsset, mint, deployment);
  const now = (await connection.getBlockTime(await connection.getSlot("confirmed"))) ?? fail("no block time");
  if (!resuming) {
    const upgraderPath = process.env.BINS_UPGRADE_KEYPAIR ?? fail("init_config needs the upgrade authority: set BINS_UPGRADE_KEYPAIR, or initialize through the upgrade multisig first.");
    if (resolve(upgraderPath) === resolve(homedir(), ".config/solana/id.json")) fail("Refusing ~/.config/solana/id.json.");
    const upgrader = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(upgraderPath, "utf8"))));
    record("init_config", await bins.initConfig(upgrader, admin.publicKey));
    record("activate_bin", await bins.activate(admin, COST, terms, now + 3_600));
  } else {
    skip("init_config, activate_bin");
  }

  // Two retirers. Their keys are saved before they are funded, so a crash cannot strand them.
  const users = {} as Record<"alice" | "bob", Keypair>;
  for (const who of ["alice", "bob"] as const) {
    const saved = state.users[who];
    users[who] = saved ? Keypair.fromSecretKey(Uint8Array.from(saved)) : Keypair.generate();
    state.users[who] = Array.from(users[who].secretKey);
  }
  save();
  const unfunded = [];
  for (const who of ["alice", "bob"] as const) {
    if ((await connection.getBalance(users[who].publicKey)) < 0.02 * LAMPORTS_PER_SOL) unfunded.push(users[who].publicKey);
  }
  if (unfunded.length > 0) {
    const ixs = unfunded.map((to) =>
      SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: to, lamports: 0.05 * LAMPORTS_PER_SOL }),
    );
    record("fund alice and bob", await sendIxs(connection, ixs, [admin]));
  }

  for (const junk of JUNK) {
    if (!state.junk[junk.name]) {
      const owner = users[junk.owner].publicKey;
      const source =
        junk.kind === "core"
          ? await coreAsset(owner, junk.name)
          : junk.kind === "spl"
            ? await junkTokens(owner, junk.name)
            : await metadataNft(owner, junk.name, junk.kind === "pnft");
      state.junk[junk.name] = source.toBase58();
      save();
    }
  }

  // Spec §4.1: give the Core junk asset's signer SOL, tokens and a Core asset of its own. The
  // client's Core intake must move them all to alice before the burn.
  const coreJunk = new PublicKey(state.junk["junk-alice-core"]);
  const coreSigner = assetSignerAddress(coreJunk);
  if (!state.signerFill && !(await connection.getAccountInfo(bins.at.receipt(coreJunk)))) {
    const tokenMints: string[] = [];
    for (let i = 0; i < SIGNER_TOKEN_ACCOUNTS; i++) {
      const tokenMint = Keypair.generate();
      const signerAccount = getAssociatedTokenAddressSync(tokenMint.publicKey, coreSigner, true);
      const ixs = [
        ...(i === 0 ? [SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: coreSigner, lamports: SIGNER_SOL })] : []),
        SystemProgram.createAccount({
          fromPubkey: admin.publicKey,
          newAccountPubkey: tokenMint.publicKey,
          lamports: await getMinimumBalanceForRentExemptMint(connection),
          space: MINT_SIZE,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeMint2Instruction(tokenMint.publicKey, 0, admin.publicKey, null),
        createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, signerAccount, coreSigner, tokenMint.publicKey),
        createMintToInstruction(tokenMint.publicKey, signerAccount, admin.publicKey, SIGNER_TOKENS),
      ];
      record(`fill the Core junk's signer (${i + 1})`, await sendIxs(connection, ixs, [admin, tokenMint]));
      tokenMints.push(tokenMint.publicKey.toBase58());
    }
    const innerAsset = await coreAsset(coreSigner, "junk-alice-core-inner");
    // What a stranger can do to any asset's signer (review finding 2): a frozen balance that can
    // never be moved, and an empty frozen account, which can still be closed.
    const frozenAccount = async (amount: bigint, label: string) => {
      const frozenMint = Keypair.generate();
      const account = getAssociatedTokenAddressSync(frozenMint.publicKey, coreSigner, true);
      const ixs = [
        SystemProgram.createAccount({
          fromPubkey: admin.publicKey,
          newAccountPubkey: frozenMint.publicKey,
          lamports: await getMinimumBalanceForRentExemptMint(connection),
          space: MINT_SIZE,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeMint2Instruction(frozenMint.publicKey, 0, admin.publicKey, admin.publicKey),
        createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, account, coreSigner, frozenMint.publicKey),
        ...(amount > 0n ? [createMintToInstruction(frozenMint.publicKey, account, admin.publicKey, amount)] : []),
        createFreezeAccountInstruction(account, frozenMint.publicKey, admin.publicKey),
      ];
      record(label, await sendIxs(connection, ixs, [admin, frozenMint]));
      return frozenMint.publicKey.toBase58();
    };
    const planted = await frozenAccount(1n, "plant a frozen balance in it");
    const emptyFrozen = await frozenAccount(0n, "plant an empty frozen account");
    state.signerFill = { tokenMints, innerAsset: innerAsset.toBase58(), planted, emptyFrozen };
    save();
  }

  // Each intake's effect on its owner's SOL: fee, receipt rent and any reward-account rent out,
  // the burned source's rent back. SOL moved out of the Core junk's signer is not counted.
  const intakeSolChange: Record<string, number> = {};
  for (const junk of JUNK) {
    const owner = users[junk.owner];
    const source = new PublicKey(state.junk[junk.name]);
    const permit = junk.kind === "spl" ? bins.at.tokenPermit(source, owner.publicKey) : bins.at.permit(source);
    const receipt = junk.kind === "spl" ? bins.at.tokenReceipt(permit) : bins.at.receipt(source);
    if (await connection.getAccountInfo(receipt)) {
      skip(`retire ${junk.name}`);
      continue;
    }
    if (!(await connection.getAccountInfo(permit))) {
      record(
        `permit ${junk.name}`,
        junk.kind === "spl"
          ? await bins.createTokenPermit(admin, source, owner.publicKey, JUNK_TOKENS, junk.reward, now + 86_400, terms)
          : await bins.createPermit(admin, source, owner.publicKey, junk.reward, now + 86_400, terms),
      );
    }
    const before = await connection.getBalance(owner.publicKey);
    const fromSigner = junk.kind === "core" ? (await assetSignerHoldings(connection, source)).lamports : 0;
    // The client must refuse while something in the signer cannot move, then retire once the
    // owner agrees to leave it behind.
    if (junk.kind === "core") {
      const refusal = await bins.retire(owner, source).then(
        () => fail("The Core intake went ahead without agreement to leave the frozen balance behind."),
        (e: Error) => e.message,
      );
      if (!refusal.includes(state.signerFill!.planted)) fail(`Unexpected refusal: ${refusal}`);
      console.log(`${"retire junk-alice-core".padEnd(34)} refused until told to leave behind ${state.signerFill!.planted.slice(0, 8)}…`);
    }
    // What `retireBatches` plans must be exactly what `retire` then sends: the web app's Gate binds a
    // human's approval to the planned transactions and lets the wallet sign no others. The owner signs
    // here as a wallet would, so every transaction handed over for a signature is seen.
    const planned = junk.kind === "core" ? await bins.retireBatches(owner.publicKey, source, { leaveBehind: true }) : [];
    const handedOver: Buffer[] = [];
    const asWallet = {
      publicKey: owner.publicKey,
      signTransaction: async (tx: Transaction) => {
        handedOver.push(tx.serializeMessage());
        tx.partialSign(owner);
        return tx;
      },
    };
    const signature =
      junk.kind === "core"
        ? await bins.retire(asWallet, source, { leaveBehind: true })
        : junk.kind === "spl"
          ? await bins.retireTokens(owner, source)
          : await bins.retireNft(owner, source);
    record(`retire ${junk.name} (${junk.kind})`, signature);
    if (junk.kind === "core") {
      const same =
        planned.length === handedOver.length &&
        planned.every((ixs, i) => {
          // Same instructions and payer under the blockhash that was really used: the bytes must be equal.
          const blockhash = Message.from(handedOver[i]).recentBlockhash;
          return new Transaction({ feePayer: owner.publicKey, blockhash, lastValidBlockHeight: 0 }).add(...ixs).serializeMessage().equals(handedOver[i]);
        });
      if (!same) fail(`retireBatches planned ${planned.length} transaction(s); retire had ${handedOver.length} signed, or they differ.`);
      console.log(`${"retire plan (retireBatches)".padEnd(34)} matched the ${handedOver.length} transaction(s) retire sent`);
    }
    intakeSolChange[junk.name] = ((await connection.getBalance(owner.publicKey)) - before - fromSigner) / LAMPORTS_PER_SOL;
  }

  if ("active" in (await bins.campaign()).status) {
    record("close_campaign", await bins.close(admin, admin.publicKey));
  } else {
    skip("close_campaign");
  }

  const aliceToken = getAssociatedTokenAddressSync(mint, users.alice.publicKey);
  const bobToken = getAssociatedTokenAddressSync(mint, users.bob.publicKey);
  const bobHeld = (await connection.getTokenAccountBalance(bobToken)).value.amount;
  if (BigInt(bobHeld) > 0n) {
    record(
      `bob sends ${bobHeld} to alice`,
      await sendIxs(connection, [createTransferInstruction(bobToken, aliceToken, users.bob.publicKey, BigInt(bobHeld))], [users.bob]),
    );
  }
  if ("active" in (await bins.bin()).status) {
    // §4.6: the quote is actionable only now that the campaign is closed; alice approves it.
    const quote = await bins.redemptionQuote();
    console.log(`quote: original ${quote.originalCampaignAmount}, tokens required now ${quote.tokensRequiredNow} (${quote.open ? "open" : quote.reason})`);
    if (!quote.open || quote.tokensRequiredNow === null) fail(`no redemption: ${quote.reason}`);
    record("redeem_bin alice", await bins.redeem(users.alice, users.alice.publicKey, quote.tokensRequiredNow));
  } else {
    skip("redeem_bin");
  }

  // Read the outcome back from the chain rather than trusting the script's own bookkeeping.
  const bin = await bins.bin();
  const campaign = await bins.campaign();
  const supply = (await getMint(connection, mint, "confirmed")).supply;
  const binData = (await connection.getAccountInfo(binAsset))?.data ?? fail("Bin asset missing");
  const binOwner = new PublicKey(binData.subarray(1, 33)).toBase58(); // Core AssetV1: key byte, then owner
  // Destroyed, as each method defines it: a Core asset emptied to its burned marker; an NFT with
  // no supply and no master edition; SPL junk with no supply.
  const burned = await Promise.all(
    JUNK.map(async (junk) => {
      const source = new PublicKey(state.junk[junk.name]);
      if (junk.kind === "core") {
        const info = await connection.getAccountInfo(source);
        return !info || (info.data.length <= 1 && info.data.every((b) => b === 0));
      }
      const supply = (await getMint(connection, source, "confirmed")).supply;
      if (junk.kind === "spl") return supply === 0n;
      const edition = tokenMetadataAddresses(source, PublicKey.default).edition;
      return supply === 0n && (await connection.getAccountInfo(edition)) === null;
    }),
  );
  const outcome = {
    binStatus: Object.keys(bin.status)[0],
    binCost: bin.cost.toNumber(),
    receiptCount: bin.receiptCount.toNumber(),
    historyHead: Buffer.from(bin.historyHead).toString("hex"),
    campaignStatus: Object.keys(campaign.status)[0],
    paid: campaign.paid.toNumber(),
    burnedAtClose: campaign.burnedAtClose.toNumber(),
    supplyAfter: supply.toString(),
    binOwner,
    junkBurned: Object.fromEntries(JUNK.map((junk, i) => [junk.name, burned[i]])),
    coreSignerAfter: await (async () => {
      const left = await assetSignerHoldings(connection, coreJunk);
      const fill = state.signerFill!;
      const innerData = (await connection.getAccountInfo(new PublicKey(fill.innerAsset)))?.data;
      const aliceTokens = await Promise.all(
        fill.tokenMints.map((m) => connection.getTokenAccountBalance(getAssociatedTokenAddressSync(new PublicKey(m), users.alice.publicKey))),
      );
      return {
        lamports: left.lamports,
        tokenAccounts: left.tokens.length,
        onlyThePlantedBalanceLeft: left.tokens.length === 1 && left.tokens[0].mint.toBase58() === fill.planted,
        coreAssets: left.coreAssets.length,
        aliceHasTokens: aliceTokens.every((b) => b.value.amount === SIGNER_TOKENS.toString()),
        aliceHasInnerAsset: innerData ? new PublicKey(innerData.subarray(1, 33)).equals(users.alice.publicKey) : false,
      };
    })(),
  };
  console.log(outcome);

  const ok =
    outcome.binStatus === "redeemed" &&
    outcome.binCost === 65 &&
    outcome.receiptCount === 4 &&
    outcome.paid === 65 &&
    outcome.burnedAtClose === 35 &&
    outcome.supplyAfter === "0" &&
    binOwner === users.alice.publicKey.toBase58() &&
    burned.every(Boolean) &&
    outcome.coreSignerAfter.lamports === 0 &&
    outcome.coreSignerAfter.onlyThePlantedBalanceLeft &&
    outcome.coreSignerAfter.coreAssets === 0 &&
    outcome.coreSignerAfter.aliceHasTokens &&
    outcome.coreSignerAfter.aliceHasInnerAsset;

  const runsDir = new URL("../../runs/", import.meta.url);
  mkdirSync(runsDir, { recursive: true });
  const file = new URL(`${cluster}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, runsDir);
  const record_ = {
    cluster,
    rpc: RPC_URL,
    genesisHash: genesis,
    programId: PROGRAM_ID.toBase58(),
    admin: admin.publicKey.toBase58(),
    alice: users.alice.publicKey.toBase58(),
    bob: users.bob.publicKey.toBase58(),
    binAsset: binAsset.toBase58(),
    mint: mint.toBase58(),
    junk: state.junk,
    resumed: resuming,
    steps,
    intakeSolChange,
    outcome,
    passed: ok,
  };
  writeFileSync(file, JSON.stringify(record_, null, 2) + "\n");
  console.log(`run record: ${file.pathname}`);
  if (!ok) fail("The outcome does not match the expected end state.");
  console.log(
    "PASS: retired a Core asset (its signer's SOL, tokens and Core asset moved to alice first; a stranger's frozen balance left behind only once agreed), an NFT, a pNFT and SPL tokens; closed at cost 65; redeemed the Bin; supply 0.",
  );
}

main().catch((error) => {
  console.error(error);
  if (error?.logs) console.error(error.logs.join("\n"));
  process.exit(1);
});
