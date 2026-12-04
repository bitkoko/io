// What the client does before an intake, on a real validator, in the cases the demo leaves out.
//
// Core asset signer (spec §4.1, D6). A stranger can put anything into any asset's signer.
//   - Movable: SOL, a Token-2022 balance, a Core asset in a collection. All must reach the owner.
//   - Unmovable: a non-transferable Token-2022 balance and a permanently frozen Core asset, both
//     sent there by a stranger. The client must refuse, naming exactly those two, until told to
//     leave them behind; then they are all that is left.
//   - An empty frozen Token-2022 account, which Token-2022 lets its owner close.
//   - An RPC that refuses getProgramAccounts (JSON-RPC -32601, as a provider that disables the
//     method answers): the client cannot list the Core assets in the signer and must refuse.
//   Every refusal must leave everything as it was.
//
// NFTs whose master edition is the original MasterEditionV1 (spec §4.7). They are copies of two
// real 2021 NFTs in fixtures/mainnet-nfts/ with the edition rewritten into the V1 layout, loaded
// into the validator at start: Token Metadata no longer creates V1 editions.
//   - SolPunks, with a recorded token standard: Token Metadata burns it as it is; the client
//     sends the intake alone.
//   - Degenerate Ape, with none: the client must send ConvertMasterEditionV1ToV2 in the intake's
//     transaction. While a printing token is out it must refuse, naming the printing mint; once
//     the holder burns that token, it retires.
//
//   npm run client-checks -- prepare   writes the preloaded accounts to ../target/client-checks/
//   BINS_KEYPAIR=<local key> npm run client-checks -- run
// scripts/localnet-client-checks.sh does both around a fresh validator. Local validator only.

import { create, createCollection, mplCore } from "@metaplex-foundation/mpl-core";
import { createSignerFromKeypair, keypairIdentity, publicKey as umiPublicKey } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { fromWeb3JsKeypair, toWeb3JsInstruction } from "@metaplex-foundation/umi-web3js-adapters";
import { sha256 } from "@noble/hashes/sha256";
import {
  ACCOUNT_SIZE,
  AccountLayout,
  AccountState,
  AuthorityType,
  ExtensionType,
  MINT_SIZE,
  MintLayout,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createBurnInstruction,
  createFreezeAccountInstruction,
  createInitializeMint2Instruction,
  createInitializeNonTransferableMintInstruction,
  createMintToInstruction,
  createSetAuthorityInstruction,
  getAssociatedTokenAddressSync,
  getMint,
  getMintLen,
} from "@solana/spl-token";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { assetSignerAddress, assetSignerHoldings } from "../src/assetSigner.js";
import {
  BinAddresses,
  BinsClient,
  MAINNET_GENESIS_HASH,
  MPL_CORE_PROGRAM_ID,
  PROGRAM_ID,
  TOKEN_METADATA_PROGRAM_ID,
  sendIxs,
  throttledConnection,
  tokenMetadataAddresses,
} from "../src/bins.js";
import { resolveDeployment } from "../src/node.js";

const RPC_URL = process.env.BINS_RPC_URL ?? "http://127.0.0.1:8899";
const OUT = new URL("../../target/client-checks/", import.meta.url);
const NFT_FIXTURES = new URL("../../fixtures/mainnet-nfts/", import.meta.url);
const COST = 100;
const TERMS = "Bitkoko Bins client checks. Local validator only.";

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
function check(condition: boolean, message: string) {
  if (!condition) fail(message);
  console.log(`  ok  ${message}`);
}

// ---- prepare: the V1 NFTs, as accounts the validator loads at start -----------------------------

/** The two V1 cases: which fixture, and whether a printing token is out at the start. */
const V1_CASES = [
  { label: "solpunks-2021", printingTokenOut: false },
  { label: "degenerate-ape-2021", printingTokenOut: true },
] as const;

interface Prepared {
  owner: number[];
  nfts: Record<string, { mint: string; printingMint: string; oneTimeAuth: string; printingToken: string | null }>;
}

const rent = (len: number) => (128 + len) * 6960; // the local validator's rent-exempt minimum

function prepare() {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(new URL("accounts/", OUT), { recursive: true });
  const owner = Keypair.generate();
  const prepared: Prepared = { owner: Array.from(owner.secretKey), nfts: {} };
  const write = (address: PublicKey, owningProgram: PublicKey, data: Buffer, lamports = 0) => {
    const account = {
      pubkey: address.toBase58(),
      account: {
        lamports: Math.max(lamports, rent(data.length)),
        data: [data.toString("base64"), "base64"],
        owner: owningProgram.toBase58(),
        executable: false,
        rentEpoch: 0,
        space: data.length,
      },
    };
    writeFileSync(new URL(`accounts/${address.toBase58()}.json`, OUT), JSON.stringify(account) + "\n");
  };
  const mintData = (authority: PublicKey, supply: bigint) => {
    const data = Buffer.alloc(MINT_SIZE);
    MintLayout.encode(
      {
        mintAuthorityOption: 1,
        mintAuthority: authority,
        supply,
        decimals: 0,
        isInitialized: true,
        freezeAuthorityOption: 0,
        freezeAuthority: PublicKey.default,
      },
      data,
    );
    return data;
  };
  const tokenData = (mint: PublicKey, holder: PublicKey, amount: bigint) => {
    const data = Buffer.alloc(ACCOUNT_SIZE);
    AccountLayout.encode(
      {
        mint,
        owner: holder,
        amount,
        delegateOption: 0,
        delegate: PublicKey.default,
        state: AccountState.Initialized,
        isNativeOption: 0,
        isNative: 0n,
        delegatedAmount: 0n,
        closeAuthorityOption: 0,
        closeAuthority: PublicKey.default,
      },
      data,
    );
    return data;
  };

  for (const { label, printingTokenOut } of V1_CASES) {
    const fixture = JSON.parse(readFileSync(new URL(`${label}.json`, NFT_FIXTURES), "utf8"));
    for (const role of ["mint", "metadata", "collection_metadata"]) {
      const a = fixture.accounts[role];
      write(new PublicKey(a.address), new PublicKey(a.owner), Buffer.from(a.data, "base64"), a.lamports);
    }
    const mint = new PublicKey(fixture.accounts.mint.address);
    const { edition } = tokenMetadataAddresses(mint, PublicKey.default);
    const v2 = Buffer.from(fixture.accounts.edition.data, "base64");
    if (v2[0] !== 6) fail(`${label}: expected a MasterEditionV2 in the fixture`);
    // MasterEditionV1: key 2, the fixture's supply and max supply, the printing mint and the
    // one-time printing authorization mint (both with the edition as mint authority), 282 bytes.
    const printingMint = Keypair.generate().publicKey;
    const oneTimeAuth = Keypair.generate().publicKey;
    const maxSupplyEnd = v2[9] === 1 ? 18 : 10;
    const v1 = Buffer.alloc(282);
    v1[0] = 2;
    v2.copy(v1, 1, 1, maxSupplyEnd);
    printingMint.toBuffer().copy(v1, maxSupplyEnd);
    oneTimeAuth.toBuffer().copy(v1, maxSupplyEnd + 32);
    write(edition, TOKEN_METADATA_PROGRAM_ID, v1);
    write(printingMint, TOKEN_PROGRAM_ID, mintData(edition, printingTokenOut ? 1n : 0n));
    write(oneTimeAuth, TOKEN_PROGRAM_ID, mintData(edition, 0n));
    write(getAssociatedTokenAddressSync(mint, owner.publicKey), TOKEN_PROGRAM_ID, tokenData(mint, owner.publicKey, 1n));
    let printingToken: PublicKey | null = null;
    if (printingTokenOut) {
      printingToken = getAssociatedTokenAddressSync(printingMint, owner.publicKey);
      write(printingToken, TOKEN_PROGRAM_ID, tokenData(printingMint, owner.publicKey, 1n));
    }
    prepared.nfts[label] = {
      mint: mint.toBase58(),
      printingMint: printingMint.toBase58(),
      oneTimeAuth: oneTimeAuth.toBase58(),
      printingToken: printingToken?.toBase58() ?? null,
    };
  }
  writeFileSync(new URL("prepared.json", OUT), JSON.stringify(prepared, null, 2) + "\n");
  console.log(`wrote ${readdirSync(new URL("accounts/", OUT)).length} accounts to target/client-checks/accounts/`);
}

// ---- run ------------------------------------------------------------------------------------

/** A proxy in front of the validator that refuses getProgramAccounts, as some RPC providers do. */
async function refusingRpc(upstream: string): Promise<{ url: string; refused: () => number; close: () => void }> {
  let refused = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    const parsed = JSON.parse(body);
    const calls: { id: unknown; method: string }[] = Array.isArray(parsed) ? parsed : [parsed];
    if (calls.some((c) => c.method === "getProgramAccounts")) {
      refused++;
      const replies = calls.map((c) => ({ jsonrpc: "2.0", id: c.id, error: { code: -32601, message: "Method not found" } }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
      return;
    }
    const reply = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body });
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(await reply.text());
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, refused: () => refused, close: () => server.close() };
}

async function run() {
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(RPC_URL)) fail("Local validator only.");
  const keypairPath = process.env.BINS_KEYPAIR ?? fail("Set BINS_KEYPAIR to a local keypair file.");
  if (resolve(keypairPath) === resolve(homedir(), ".config/solana/id.json")) fail("Refusing ~/.config/solana/id.json.");
  const connection = throttledConnection(RPC_URL, 0);
  if ((await connection.getGenesisHash()) === MAINNET_GENESIS_HASH) fail("Refusing to run on mainnet.");
  const deployment = await resolveDeployment(connection).catch((e: Error) => fail(e.message));
  const upgraderPath = process.env.BINS_UPGRADE_KEYPAIR ?? fail("Set BINS_UPGRADE_KEYPAIR to the program's upgrade authority key.");
  if (resolve(upgraderPath) === resolve(homedir(), ".config/solana/id.json")) fail("Refusing ~/.config/solana/id.json.");
  const upgrader = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(upgraderPath, "utf8"))));
  if (!(await connection.getAccountInfo(PROGRAM_ID))?.executable) fail(`The program is not loaded at ${PROGRAM_ID.toBase58()}.`);
  if (await connection.getAccountInfo(new BinAddresses(PROGRAM_ID, PublicKey.default).config)) {
    fail("This validator already has a Bin; start a fresh one (scripts/localnet-client-checks.sh).");
  }
  const prepared: Prepared = JSON.parse(readFileSync(new URL("prepared.json", OUT), "utf8"));
  const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keypairPath, "utf8"))));
  const alice = Keypair.fromSecretKey(Uint8Array.from(prepared.owner));
  const steps: { step: string; signature: string }[] = [];
  const record = (step: string, signature: string) => {
    steps.push({ step, signature });
    console.log(`${step.padEnd(46)} ${signature}`);
  };
  const refusalOf = (promise: Promise<unknown>, what: string) =>
    promise.then(
      () => fail(`${what} went ahead`),
      (e: Error) => e.message,
    );

  // ---- A Bin, as in the demo ----
  const umi = createUmi(RPC_URL).use(mplCore()).use(keypairIdentity(fromWeb3JsKeypair(admin)));
  const adminSigner = createSignerFromKeypair(umi, fromWeb3JsKeypair(admin));
  const coreAsset = async (owner: PublicKey, name: string, extra: Record<string, unknown> = {}) => {
    const asset = Keypair.generate();
    const ixs = create(umi, {
      asset: createSignerFromKeypair(umi, fromWeb3JsKeypair(asset)),
      payer: adminSigner,
      name,
      uri: `https://example.invalid/${name}.json`,
      owner: umiPublicKey(owner.toBase58()),
      ...extra,
    })
      .getInstructions()
      .map(toWeb3JsInstruction);
    record(`create ${name}`, await sendIxs(connection, ixs, [admin, asset]));
    return asset.publicKey;
  };
  const binAsset = await coreAsset(admin.publicKey, "client-checks-bin");
  const rewardMint = Keypair.generate();
  const at = new BinAddresses(PROGRAM_ID, binAsset);
  record(
    "reward mint, reserve, no authority",
    await sendIxs(
      connection,
      [
        SystemProgram.createAccount({
          fromPubkey: admin.publicKey,
          newAccountPubkey: rewardMint.publicKey,
          lamports: await connection.getMinimumBalanceForRentExemption(MINT_SIZE),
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
  const terms = Array.from(sha256(new TextEncoder().encode(TERMS)));
  const now = (await connection.getBlockTime(await connection.getSlot("confirmed"))) ?? fail("no block time");
  record("init_config", await bins.initConfig(upgrader, admin.publicKey));
  // The Bin only ever goes to a wallet: a program, a mint or a token account could not move it on (L-3).
  for (const [what, address] of [
    ["a program", MPL_CORE_PROGRAM_ID],
    ["another program", TOKEN_METADATA_PROGRAM_ID],
    ["a mint", rewardMint.publicKey],
    ["a token account", at.reserve(rewardMint.publicKey)],
  ] as const) {
    const refusal = await bins.activateIx(admin.publicKey, COST, terms, now + 3_600, address).then(() => null, (e: Error) => e.message);
    if (!refusal?.includes("not a wallet")) fail(`activating with ${what} as the recovery recipient was not refused: ${refusal}`);
    const redeem = await bins.redeemIx(alice.publicKey, address, 1n).then(() => null, (e: Error) => e.message);
    if (!redeem?.includes("not a wallet")) fail(`redeeming to ${what} was not refused: ${redeem}`);
  }
  record("activate_bin", await bins.activate(admin, COST, terms, now + 3_600));
  record(
    "fund alice",
    await sendIxs(connection, [SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: alice.publicKey, lamports: LAMPORTS_PER_SOL })], [admin]),
  );
  const exists = async (address: PublicKey) => (await connection.getAccountInfo(address)) !== null;
  // Core leaves a burned asset as a one-byte account holding key 0, so it cannot be created again.
  const burned = async (asset: PublicKey) => {
    const data = (await connection.getAccountInfo(asset))?.data ?? Buffer.alloc(0);
    return data.length <= 1 && data.every((b) => b === 0);
  };
  const rewards = async () => {
    const account = getAssociatedTokenAddressSync(rewardMint.publicKey, alice.publicKey);
    return (await exists(account)) ? BigInt((await connection.getTokenAccountBalance(account)).value.amount) : 0n;
  };

  // ---- 1. Core asset signer ----
  console.log("\n1. Core asset signer");
  const junk = await coreAsset(alice.publicKey, "client-checks-core-junk");
  const signer = assetSignerAddress(junk);
  record("permit client-checks-core-junk", await bins.createPermit(admin, junk, alice.publicKey, 10, now + 3_600, terms));

  const mint2022 = async (decimals: number, options: { nonTransferable?: boolean; freezeAuthority?: boolean } = {}) => {
    const mint = Keypair.generate();
    const space = getMintLen(options.nonTransferable ? [ExtensionType.NonTransferable] : []);
    const ixs: TransactionInstruction[] = [
      SystemProgram.createAccount({
        fromPubkey: admin.publicKey,
        newAccountPubkey: mint.publicKey,
        lamports: await connection.getMinimumBalanceForRentExemption(space),
        space,
        programId: TOKEN_2022_PROGRAM_ID,
      }),
      ...(options.nonTransferable ? [createInitializeNonTransferableMintInstruction(mint.publicKey, TOKEN_2022_PROGRAM_ID)] : []),
      createInitializeMint2Instruction(
        mint.publicKey,
        decimals,
        admin.publicKey,
        options.freezeAuthority ? admin.publicKey : null,
        TOKEN_2022_PROGRAM_ID,
      ),
    ];
    return { mint: mint.publicKey, ixs, signers: [mint] };
  };
  const signerAccount = (mint: PublicKey) => getAssociatedTokenAddressSync(mint, signer, true, TOKEN_2022_PROGRAM_ID);

  // Movable: SOL, a Token-2022 balance, a Core asset in a collection.
  const movable = await mint2022(6);
  record(
    "signer: SOL and a Token-2022 balance",
    await sendIxs(
      connection,
      [
        SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: signer, lamports: 0.01 * LAMPORTS_PER_SOL }),
        ...movable.ixs,
        createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, signerAccount(movable.mint), signer, movable.mint, TOKEN_2022_PROGRAM_ID),
        createMintToInstruction(movable.mint, signerAccount(movable.mint), admin.publicKey, 1_000_000n, [], TOKEN_2022_PROGRAM_ID),
      ],
      [admin, ...movable.signers],
    ),
  );
  const collection = Keypair.generate();
  record(
    "create a Core collection",
    await sendIxs(
      connection,
      createCollection(umi, {
        collection: createSignerFromKeypair(umi, fromWeb3JsKeypair(collection)),
        payer: adminSigner,
        name: "client-checks-collection",
        uri: "https://example.invalid/collection.json",
      })
        .getInstructions()
        .map(toWeb3JsInstruction),
      [admin, collection],
    ),
  );
  const inCollection = await coreAsset(signer, "signer: Core asset in a collection", {
    collection: umiPublicKey(collection.publicKey.toBase58()),
  });

  // What a stranger can put there that cannot move: a non-transferable Token-2022 balance and a
  // Core asset frozen for good. And an empty frozen Token-2022 account, which can still be closed.
  const nonTransferable = await mint2022(0, { nonTransferable: true });
  const frozen = await mint2022(0, { freezeAuthority: true });
  record(
    "signer: non-transferable balance, empty frozen account",
    await sendIxs(
      connection,
      [
        ...nonTransferable.ixs,
        createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, signerAccount(nonTransferable.mint), signer, nonTransferable.mint, TOKEN_2022_PROGRAM_ID),
        createMintToInstruction(nonTransferable.mint, signerAccount(nonTransferable.mint), admin.publicKey, 5n, [], TOKEN_2022_PROGRAM_ID),
        ...frozen.ixs,
        createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, signerAccount(frozen.mint), signer, frozen.mint, TOKEN_2022_PROGRAM_ID),
        createFreezeAccountInstruction(signerAccount(frozen.mint), frozen.mint, admin.publicKey, [], TOKEN_2022_PROGRAM_ID),
      ],
      [admin, ...nonTransferable.signers, ...frozen.signers],
    ),
  );
  const frozenAsset = await coreAsset(signer, "signer: Core asset frozen for good", {
    plugins: [{ type: "PermanentFreezeDelegate", frozen: true }],
  });

  const filled = await assetSignerHoldings(connection, junk);
  check(
    filled.lamports === 0.01 * LAMPORTS_PER_SOL && filled.tokens.length === 3 && filled.coreAssets.length === 2,
    "the signer holds 0.01 SOL, three Token-2022 accounts and two Core assets",
  );
  const state = async () =>
    JSON.stringify({
      junk: await burned(junk),
      receipt: await exists(bins.at.receipt(junk)),
      used: (await (await bins.accounts()).permit.fetch(bins.at.permit(junk))).used,
      rewards: (await rewards()).toString(),
      signer: await assetSignerHoldings(connection, junk),
    }, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  const before = await state();

  // An RPC that refuses getProgramAccounts.
  const proxy = await refusingRpc(RPC_URL);
  const viaProxy = new BinsClient(new Connection(proxy.url, "confirmed"), binAsset, rewardMint.publicKey, deployment);
  const noListing = await refusalOf(viaProxy.retire(alice, junk, { leaveBehind: true }), "the Core intake through an RPC that cannot list Core assets");
  proxy.close();
  check(proxy.refused() > 0 && noListing.includes("Could not list the Core assets owned by"), `refused: ${noListing.split("\n")[0].slice(0, 110)}…`);
  check((await state()) === before, "nothing changed");

  // The unmovable items.
  const unmovable = await refusalOf(bins.retire(alice, junk), "the Core intake without agreement to leave items behind");
  const named = unmovable.split("\n").filter((l) => l.startsWith("  - "));
  console.log(unmovable.replace(/^/gm, "      "));
  check(
    named.length === 2 &&
      named.some((l) => l.includes(nonTransferable.mint.toBase58())) &&
      named.some((l) => l.includes(`Core asset ${frozenAsset.toBase58()}`)),
    "refused, naming exactly the non-transferable balance and the frozen Core asset",
  );
  check((await state()) === before, "nothing changed");

  record("retire client-checks-core-junk, leaving 2 behind", await bins.retire(alice, junk, { leaveBehind: true }));
  const left = await assetSignerHoldings(connection, junk);
  check((await burned(junk)) && (await exists(bins.at.receipt(junk))), "the Core junk is burned and has a receipt");
  check((await rewards()) === 10n, "alice was paid 10");
  check(left.lamports === 0, "no SOL left in the signer");
  check(
    left.tokens.length === 1 && left.tokens[0].mint.equals(nonTransferable.mint),
    "the only token account left in the signer is the non-transferable one",
  );
  check(!(await exists(signerAccount(frozen.mint))), "the empty frozen Token-2022 account was closed");
  check(left.coreAssets.length === 1 && left.coreAssets[0].equals(frozenAsset), "the only Core asset left in the signer is the frozen one");
  const aliceTokens = await connection.getTokenAccountBalance(getAssociatedTokenAddressSync(movable.mint, alice.publicKey, false, TOKEN_2022_PROGRAM_ID));
  check(aliceTokens.value.amount === "1000000", "alice holds the 1,000,000 Token-2022 units");
  const owner = async (asset: PublicKey) => new PublicKey((await connection.getAccountInfo(asset))!.data.subarray(1, 33));
  check((await owner(inCollection)).equals(alice.publicKey), "alice owns the Core asset in the collection");

  // ---- 2. NFTs with a V1 master edition ----
  console.log("\n2. NFTs with a V1 master edition");
  const outcome: Record<string, unknown> = {};
  for (const { label, printingTokenOut } of V1_CASES) {
    const nft = prepared.nfts[label];
    const mint = new PublicKey(nft.mint);
    const { edition } = tokenMetadataAddresses(mint, PublicKey.default);
    check((await connection.getAccountInfo(edition))?.data[0] === 2, `${label}: its master edition is a V1`);
    record(`permit ${label}`, await bins.createPermit(admin, mint, alice.publicKey, 5, now + 3_600, terms));
    const paid = await rewards();

    if (printingTokenOut) {
      const before = JSON.stringify([(await getMint(connection, mint)).supply.toString(), await exists(edition), await exists(bins.at.receipt(mint))]);
      const refusal = await refusalOf(bins.retireNft(alice, mint), `${label} with a printing token out`);
      check(refusal.includes(nft.printingMint) && refusal.includes("now 1"), `refused, naming the printing mint: ${refusal.slice(0, 90)}…`);
      const after = JSON.stringify([(await getMint(connection, mint)).supply.toString(), await exists(edition), await exists(bins.at.receipt(mint))]);
      check(after === before, "nothing changed");
      record(
        `${label}: alice burns the printing token`,
        await sendIxs(connection, [createBurnInstruction(new PublicKey(nft.printingToken!), new PublicKey(nft.printingMint), alice.publicKey, 1n)], [alice]),
      );
    }

    const ixs = await bins.retireNftIxs(alice.publicKey, mint);
    const converts = ixs.length === 2 && ixs[0].programId.equals(TOKEN_METADATA_PROGRAM_ID) && ixs[0].data[0] === 12;
    check(printingTokenOut ? converts : ixs.length === 1, printingTokenOut ? "the client converts it in the intake transaction" : "the client sends the intake alone");
    const signature = await bins.retireNft(alice, mint);
    record(`retire ${label}`, signature);
    check((await getMint(connection, mint)).supply === 0n, `${label}: supply 0`);
    check(!(await exists(edition)) && !(await exists(getAssociatedTokenAddressSync(mint, alice.publicKey))), `${label}: edition and token account closed`);
    check((await exists(bins.at.receipt(mint))) && (await rewards()) === paid + 5n, `${label}: receipt written, alice paid 5`);
    outcome[label] = { converted: printingTokenOut, refusedWhilePrintingTokenOut: printingTokenOut, retired: true };
  }

  mkdirSync(new URL("../../runs/", import.meta.url), { recursive: true });
  const file = new URL(`../../runs/client-checks-localnet-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, import.meta.url);
  writeFileSync(
    file,
    JSON.stringify(
      {
        cluster: "localnet",
        programId: PROGRAM_ID.toBase58(),
        steps,
        coreSigner: {
          refusedByRpcWithoutGetProgramAccounts: true,
          refusedNaming: [nonTransferable.mint.toBase58(), frozenAsset.toBase58()],
          leftBehind: { tokenAccounts: left.tokens.map((t) => t.account.toBase58()), coreAssets: left.coreAssets.map((a) => a.toBase58()) },
          moved: { token2022Units: aliceTokens.value.amount, coreAssetInCollection: inCollection.toBase58() },
          emptyFrozenToken2022AccountClosed: true,
        },
        v1Nfts: outcome,
        passed: true,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(`\nPASS. Run record: ${file.pathname}`);
}

const mode = process.argv[2];
if (mode === "prepare") prepare();
else if (mode === "run") run().catch((e) => fail(String(e?.stack ?? e)));
else fail("Usage: client-checks prepare | run");
