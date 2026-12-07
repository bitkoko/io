// The Gateway program on the test bed's local validator, and every step of a migration, end to end:
// a reviewed source, a route the creator signs, a metadata set, a retirement on anvil, the attesters' statement,
// and the claim. The admin and attester keys are derived from fixed labels so every test file finds the same
// Gateway; they exist for this local validator only.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { BN } from "@coral-xyz/anchor";
import { createCollection, mplCore, type CreateCollectionArgsPlugin } from "@metaplex-foundation/mpl-core";
import { createNoopSigner, createSignerFromKeypair, publicKey as umiKey, signerIdentity } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { fromWeb3JsKeypair, toWeb3JsInstruction } from "@metaplex-foundation/umi-web3js-adapters";
import { ed25519 } from "@noble/curves/ed25519";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  sendAndConfirmTransaction,
  SendTransactionError,
  SystemProgram,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { hexToBytes, type Address } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { readBalanceStatement, signStatement, type StatementSignature } from "@/migration/attester";
import { balanceStatementDigest, merkleProof, merkleRoot, metadataLeafHash, retirementAddressV2, type BalanceStatement, type SourceStandard } from "@/migration/gateway-encoding";
import {
  claimInstructions,
  closeRouteInstruction,
  gatewayAddresses,
  gatewayProgram,
  recordStatementInstructions,
  reserveInstruction,
  routeAuthorizationMessage,
  sealRouteInstruction,
  settleInstruction,
} from "@/migration/gateway-program";
import { routeCollectionPlugins } from "@/migration/route-collection";
import { chainClocks, registrationFinal, settlementMargin } from "@/migration/retire-check";
import { retirementAddressFor, type FlowDeps } from "@/migration/flow";
import type { DeploymentRoute } from "@/migration/deployment";
import { anvil, CHAIN_ID, client, finalize, second } from "./evm";

/** The test bed's claim window: short, so a close, the claims during it and the seal after it all run in a test. */
export const CLAIM_WINDOW_SECONDS = 10;

const RPC = process.env.GATEWAY_TEST_SOLANA_RPC!;
export const connection = new Connection(RPC, "confirmed");
export const program = gatewayProgram(connection);
export const at = gatewayAddresses(program.programId);
const BPF_UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

const seed = (label: string) => createHash("sha256").update(`bitkoko-gateway-test/${label}`).digest();
export const admin = Keypair.fromSeed(seed("admin"));
export const attesterKeys = [0, 1, 2].map((i) => new Uint8Array(seed(`attester-${i}`)));
export const attesterPublicKeys = attesterKeys.map((k) => ed25519.getPublicKey(k));
export const THRESHOLD = 2;
const bytes = (u: Uint8Array) => Array.from(u);

export async function airdrop(to: PublicKey, sol = 10) {
  const signature = await connection.requestAirdrop(to, sol * LAMPORTS_PER_SOL);
  await connection.confirmTransaction({ signature, ...(await connection.getLatestBlockhash()) }, "confirmed");
}

export async function funded(sol = 10) {
  const key = Keypair.generate();
  await airdrop(key.publicKey, sol);
  return key;
}

export async function sendTx(instructions: TransactionInstruction[], signers: Keypair[]) {
  return sendAndConfirmTransaction(connection, new Transaction().add(...instructions), signers, { commitment: "confirmed" });
}

/** Sends a transaction that must fail; returns its error and logs, to match against the program's error name. */
export async function refusal(instructions: TransactionInstruction[], signers: Keypair[]): Promise<string> {
  try {
    await sendTx(instructions, signers);
  } catch (e) {
    const logs = e instanceof SendTransactionError ? e.logs : undefined;
    return [e instanceof Error ? e.message : String(e), ...(logs ?? [])].join("\n");
  }
  throw new Error("The transaction was expected to be refused, and it succeeded.");
}

let genesisHash: Uint8Array;
let ready: Promise<void> | undefined;

/** Initialises the Gateway once per validator (idempotent across test files). */
export const ensureGateway = () => (ready ??= initialise());

async function initialise() {
  genesisHash = new PublicKey(await connection.getGenesisHash()).toBytes();
  await airdrop(admin.publicKey, 100);
  if (await connection.getAccountInfo(at.config)) return;
  const upgradeAuthority = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.GATEWAY_TEST_UPGRADE_AUTHORITY!, "utf8")) as number[]));
  await airdrop(upgradeAuthority.publicKey);
  const programData = PublicKey.findProgramAddressSync([program.programId.toBytes()], BPF_UPGRADEABLE_LOADER)[0];
  const init = (authority: PublicKey) =>
    program.methods
      .initConfig({
        admin: admin.publicKey,
        genesisHash: bytes(genesisHash),
        attesters: attesterPublicKeys.map(bytes),
        threshold: THRESHOLD,
        releaseDelay: new BN(7 * 86_400),
        claimWindow: new BN(CLAIM_WINDOW_SECONDS),
      })
      .accountsStrict({ authority, program: program.programId, programData, config: at.config, systemProgram: SystemProgram.programId })
      .instruction();
  // Nobody but the upgrade authority can initialise it: checked here, the only moment it can be.
  const stranger = await funded();
  const refused = await refusal([await init(stranger.publicKey)], [stranger]);
  if (!refused.includes("NotUpgradeAuthority")) throw new Error(`A stranger's initialisation was not refused as expected:\n${refused}`);
  await sendTx([await init(upgradeAuthority.publicKey)], [upgradeAuthority]);
}

export type SourceKindArg = { erc721: Record<string, never> } | { erc1155: { copiesPerToken: BN } } | { creatorEncoded1155: Record<string, never> };
export const KIND = {
  erc721: { erc721: {} } as SourceKindArg,
  erc1155: (copies: number) => ({ erc1155: { copiesPerToken: new BN(copies) } }) as SourceKindArg,
  creatorEncoded: { creatorEncoded1155: {} } as SourceKindArg,
};
const standardOf = (kind: SourceKindArg): SourceStandard => ("erc721" in kind ? "ERC-721" : "ERC-1155");

export const addSourceInstruction = (contract: Address, kind: SourceKindArg, signer = admin.publicKey) =>
  program.methods
    .addSource({ chainId: new BN(CHAIN_ID.toString()), contract: bytes(hexToBytes(contract)), kind, reviewSha256: bytes(new Uint8Array(32).fill(0x5e)) })
    .accountsStrict({ admin: signer, config: at.config, source: at.source(CHAIN_ID, contract), systemProgram: SystemProgram.programId })
    .instruction();

export async function addSource(contract: Address, kind: SourceKindArg) {
  await sendTx([await addSourceInstruction(contract, kind)], [admin]);
}

export interface Route {
  route: PublicKey;
  collection: Keypair;
  /** The creator's Solana wallet: the collection's update authority until sealed. */
  collectionAuthority: Keypair;
  metadataAuthority: Keypair;
  contract: Address;
  standard: SourceStandard;
}

export interface RouteOptions {
  contract: Address;
  kind: SourceKindArg;
  creator: PrivateKeyAccount;
  /** Who actually signs the authorization; default the creator. */
  signer?: PrivateKeyAccount;
  withAdmin?: boolean;
  royaltyBasisPoints?: number;
  name?: string;
  /** Replaces the collection's plugins, to try shapes the Gateway must refuse. */
  plugins?: (route: PublicKey, authority: PublicKey) => CreateCollectionArgsPlugin[];
  /** Who holds the new collection: the route (the only shape the Gateway accepts), or the creator's wallet (refused). */
  heldBy?: "route" | "creator";
}

/** The route's transaction: the creator's wallet creates the collection, held by the route, then `register_route` (§8). */
export async function routeTransaction(o: RouteOptions) {
  const collection = Keypair.generate();
  const collectionAuthority = await funded();
  const metadataAuthority = await funded();
  const route = at.route(collection.publicKey);
  const name = o.name ?? "Migrated Test Collection";
  const uri = "https://arweave.net/test-collection";
  const collectionJsonSha256 = new Uint8Array(createHash("sha256").update(`{"name":"${name}"}`).digest());
  const royalty = o.royaltyBasisPoints ?? 500;

  const umi = createUmi(RPC, "confirmed").use(mplCore()).use(signerIdentity(createNoopSigner(umiKey(collectionAuthority.publicKey.toBase58()))));
  const plugins = o.plugins
    ? o.plugins(route, collectionAuthority.publicKey)
    : routeCollectionPlugins({ royaltyBasisPoints: royalty || undefined, royaltyWallet: royalty ? umiKey(collectionAuthority.publicKey.toBase58()) : undefined });
  const create = createCollection(umi, {
    collection: createSignerFromKeypair(umi, fromWeb3JsKeypair(collection)),
    name,
    uri,
    updateAuthority: umiKey((o.heldBy === "creator" ? collectionAuthority.publicKey : route).toBase58()),
    plugins,
  })
    .getInstructions()
    .map(toWeb3JsInstruction);

  const message = routeAuthorizationMessage({
    chainId: CHAIN_ID,
    contract: o.contract,
    creator: o.creator.address,
    genesisHash,
    gateway: program.programId,
    collection: collection.publicKey,
    collectionAuthority: collectionAuthority.publicKey,
    collectionName: name,
    collectionUri: uri,
    collectionMetadataSha256: collectionJsonSha256,
    royalties: royalty ? { basisPoints: royalty, wallet: collectionAuthority.publicKey } : null,
    route,
    metadataAuthority: metadataAuthority.publicKey,
    nonce: 1n,
  });
  const signature = await (o.signer ?? o.creator).signMessage({ message });
  const register = await program.methods
    .registerRoute({
      creator: bytes(hexToBytes(o.creator.address)),
      collectionMetadataSha256: bytes(collectionJsonSha256),
      metadataAuthority: metadataAuthority.publicKey,
      nonce: new BN(1),
      signature: bytes(hexToBytes(signature)),
    })
    .accountsStrict({
      payer: collectionAuthority.publicKey,
      collectionAuthority: collectionAuthority.publicKey,
      admin: o.withAdmin ? admin.publicKey : null,
      config: at.config,
      source: at.source(CHAIN_ID, o.contract),
      collection: collection.publicKey,
      route,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
  const signers = [collectionAuthority, collection, ...(o.withAdmin ? [admin] : [])];
  const setup: Route = { route, collection, collectionAuthority, metadataAuthority, contract: o.contract, standard: standardOf(o.kind) };
  return { instructions: [...create, register], signers, setup, message };
}

export async function createRoute(o: RouteOptions): Promise<Route> {
  const t = await routeTransaction(o);
  await sendTx(t.instructions, t.signers);
  return t.setup;
}

export interface Piece {
  tokenId: bigint;
  name: string;
  uri: string;
  content: Uint8Array;
}

export const piece = (tokenId: bigint, name: string): Piece => ({
  tokenId,
  name,
  uri: `https://arweave.net/${name.replace(/\W/g, "-")}`,
  content: new Uint8Array(createHash("sha256").update(`{"name":"${name}"}`).digest()),
});

const sourceOf = (r: Route, tokenId: bigint) => ({ chainId: CHAIN_ID, contract: r.contract, standard: r.standard, tokenId });
const leafOf = (r: Route, p: Piece) => metadataLeafHash({ route: r.route.toBytes(), source: sourceOf(r, p.tokenId), name: p.name, uri: p.uri, contentHash: p.content });

export interface MetadataSet {
  index: number;
  proof: (p: Piece) => Uint8Array[];
}

/** The route's metadata authority approves `pieces` as one append-only set (§6). */
export async function addMetadataSet(r: Route, pieces: Piece[]): Promise<MetadataSet> {
  const index = (await program.account.route.fetch(r.route)).metadataSets;
  const leaves = pieces.map((p) => leafOf(r, p));
  const ix = await program.methods
    .addMetadataSet(bytes(merkleRoot(leaves)))
    .accountsStrict({
      payer: r.metadataAuthority.publicKey,
      metadataAuthority: r.metadataAuthority.publicKey,
      route: r.route,
      metadataSet: at.metadataSet(r.route, index),
      systemProgram: SystemProgram.programId,
    })
    .instruction();
  await sendTx([ix], [r.metadataAuthority]);
  // The proof of the approved leaf for this token: what a claim with altered metadata would have to reuse.
  return { index, proof: (p) => merkleProof(leaves, Math.max(0, pieces.findIndex((q) => q.tokenId === p.tokenId))) };
}

/** Where a holder sends `tokenId` to migrate it on route `r` for `recipient` (§3), on this deployment. */
export const retirementAddress = (r: Route, recipient: PublicKey, tokenId: bigint, destination = { genesisHash, gatewayProgram: program.programId.toBytes() }): Address =>
  retirementAddressV2(destination, { kind: "migrate", target: r.route.toBytes() }, recipient.toBytes(), sourceOf(r, tokenId));

/** The attesters' side: make the retirement final, read the statement under §4's rules, and sign with two of three. */
export async function attest(r: Route, holder: Address, tokenId: bigint, signers = [0, 2]) {
  await finalize();
  const result = await readBalanceStatement(client, second, { source: sourceOf(r, tokenId), holder });
  if (!result.ok) throw new Error(result.reason);
  return { statement: result.statement, signatures: signers.map((i) => signStatement(result.statement, attesterKeys[i])) };
}

/** Records a statement (§4): the attesters' signatures and `record_statement`. */
export async function recordTransaction(statement: BalanceStatement, signatures: StatementSignature[], signedDigest?: Uint8Array, payer?: Keypair) {
  const submitter = payer ?? (await funded());
  return { instructions: await recordStatementInstructions(program, submitter.publicKey, statement, signatures, signedDigest), signers: [submitter] };
}

export async function record(statement: BalanceStatement, signatures: StatementSignature[]) {
  const t = await recordTransaction(statement, signatures);
  return sendTx(t.instructions, t.signers);
}

export const recordRefusal = async (statement: BalanceStatement, signatures: StatementSignature[], signedDigest?: Uint8Array) => {
  const t = await recordTransaction(statement, signatures, signedDigest);
  return refusal(t.instructions, t.signers);
};

const isRecorded = async (s: BalanceStatement) =>
  (await connection.getAccountInfo(at.statement(hexToBytes(balanceStatementDigest(s)), (await program.account.config.fetch(at.config)).attesterEpoch))) !== null;

export interface ClaimOptions {
  route: Route;
  recipient: PublicKey;
  statement: BalanceStatement;
  /** Used to record the statement first, when it is not recorded yet. */
  signatures?: StatementSignature[];
  piece: Piece;
  set: MetadataSet;
  count?: number;
  payer?: Keypair;
  /** Copies already claimed; default read from the ledger. */
  alreadyClaimed?: bigint;
  /** The attester epoch of the record to claim on; default the current one. */
  epoch?: number;
}

export async function claimTransaction(o: ClaimOptions) {
  const payer = o.payer ?? (await funded());
  const ledger = await program.account.migrationLedger.fetchNullable(at.ledger(o.statement.holder));
  const instructions = await claimInstructions(program, {
    payer: payer.publicKey,
    route: o.route.route,
    collection: o.route.collection.publicKey,
    recipient: o.recipient,
    statement: o.statement,
    alreadyClaimed: o.alreadyClaimed ?? BigInt(ledger?.claimed.toString() ?? 0),
    count: o.count ?? 1,
    metadata: { name: o.piece.name, uri: o.piece.uri, contentSha256: o.piece.content },
    setIndex: o.set.index,
    proof: o.set.proof(o.piece),
    epoch: o.epoch,
  });
  return { instructions, signers: [payer] };
}

export interface ReserveOptions {
  route: Route;
  recipient: PublicKey;
  tokenId: bigint;
  piece: Piece;
  set: MetadataSet;
  payer?: Keypair;
  /** Another retirement address than the one route, recipient and token derive, which the program must refuse. */
  retirementAddress?: Address;
}

/** `reserve_migration`: registers a migration before its retirement (§5). */
export async function reserveTransaction(o: ReserveOptions) {
  const payer = o.payer ?? (await funded());
  const ix = await reserveInstruction(program, {
    payer: payer.publicKey,
    route: o.route.route,
    recipient: o.recipient,
    retirementAddress: o.retirementAddress ?? retirementAddress(o.route, o.recipient, o.tokenId),
    tokenId: o.tokenId,
    metadata: { name: o.piece.name, uri: o.piece.uri, contentSha256: o.piece.content },
    setIndex: o.set.index,
    proof: o.set.proof(o.piece),
  });
  return { instructions: [ix], signers: [payer] };
}

export async function reserve(o: ReserveOptions) {
  const t = await reserveTransaction(o);
  return sendTx(t.instructions, t.signers);
}

export const reserveRefusal = async (o: ReserveOptions) => {
  const t = await reserveTransaction(o);
  return refusal(t.instructions, t.signers);
};

export const isRegistered = async (holder: Address) => (await connection.getAccountInfo(at.ledger(holder))) !== null;

/**
 * Registers the claim's migration first, as the app does, when it is not registered yet and the claim's own route,
 * recipient and token derive the statement's address (otherwise there is nothing to register, and the claim is refused
 * on its own). Returns the registration's refusal, if it was refused.
 */
async function registerFor(o: ClaimOptions): Promise<string | null> {
  if (await isRegistered(o.statement.holder)) return null;
  if (retirementAddress(o.route, o.recipient, o.statement.tokenId).toLowerCase() !== o.statement.holder.toLowerCase()) return null;
  const t = await reserveTransaction({ route: o.route, recipient: o.recipient, tokenId: o.statement.tokenId, piece: o.piece, set: o.set });
  try {
    await sendTx(t.instructions, t.signers);
    return null;
  } catch {
    return refusal(t.instructions, t.signers).catch((e: Error) => e.message);
  }
}

/** Registers the migration and records the statement if needed (transactions of their own), then claims. */
export async function claim(o: ClaimOptions) {
  const refused = await registerFor(o);
  if (refused) throw new Error(`The registration was refused: ${refused}`);
  if (o.signatures && !(await isRecorded(o.statement))) await record(o.statement, o.signatures);
  const t = await claimTransaction(o);
  return sendTx(t.instructions, t.signers);
}

export async function claimRefusal(o: ClaimOptions) {
  const refused = await registerFor(o);
  if (refused) return refused;
  if (o.signatures && !(await isRecorded(o.statement))) await record(o.statement, o.signatures);
  const t = await claimTransaction(o);
  return refusal(t.instructions, t.signers);
}

/** Records the statement if needed, then `settle_migration` (§8). */
export async function settleTransaction(r: Route, statement: BalanceStatement, signatures?: StatementSignature[]) {
  if (signatures && !(await isRecorded(statement))) await record(statement, signatures);
  const payer = await funded();
  return { instructions: [await settleInstruction(program, { route: r.route, retirementAddress: statement.holder, statement })], signers: [payer] };
}

export async function settle(r: Route, statement: BalanceStatement, signatures?: StatementSignature[]) {
  const t = await settleTransaction(r, statement, signatures);
  return sendTx(t.instructions, t.signers);
}

export async function settleRefusal(r: Route, statement: BalanceStatement, signatures?: StatementSignature[]) {
  const t = await settleTransaction(r, statement, signatures);
  return refusal(t.instructions, t.signers);
}

/** `close_route`, signed by `signer` (the route's collection authority, or someone the program must refuse). */
export const closeRouteIx = (r: Route, signer: PublicKey) => closeRouteInstruction(program, { collectionAuthority: signer, route: r.route });

/** `seal_route`, paid by anyone. */
export const sealRouteIx = (r: Route, payer: PublicKey) => sealRouteInstruction(program, { payer, route: r.route, collection: r.collection.publicKey });

/** Retries `attempt` until it stops throwing, for up to `ms`; for what waits on the validator's clock. */
export async function eventually<T>(attempt: () => Promise<T>, ms = 15_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      return await attempt();
    } catch (e) {
      if (Date.now() > until) throw e;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

/**
 * Waits until Solana has finalized a registration (about 13 s), as the app does before it offers the retirement, then
 * makes one Ethereum block. anvil makes blocks only for transactions, so its clock stands still during that wait, and
 * this test bed's short deadline, counted from the old block, would be past when the retirement is sent. A real chain
 * keeps making blocks.
 */
export async function registrationFinalized(flow: FlowDeps, route: DeploymentRoute, recipient: PublicKey, tokenId: bigint): Promise<void> {
  const ledger = at.ledger(retirementAddressFor(flow.deployment, route, recipient, tokenId));
  if (!(await registrationFinal(flow, ledger))) throw new Error("Solana did not finalize the registration.");
  await anvil.mine({ blocks: 1 });
}

/**
 * Waits until a retirement prepared now gets its deadline at least `margin` seconds before the earliest settlement, one
 * second more than the app asks (retire-check.ts). anvil mines each test transaction in a block of its own and, when they
 * come faster than one a second, dates each a second after the last, so a burst of transactions runs its clock seconds
 * ahead of Solana's (Ethereum's twelve-second slots never do). The app's strict check then rightly refuses, so a test that
 * expects a retirement to be offered first waits for Solana's clock to catch up, instead of the check being loosened (Codex
 * re-review of c791668). Tests of the refusals do not call it.
 */
export async function clockMargin(flow: FlowDeps, margin?: number): Promise<void> {
  await eventually(async () => {
    const clocks = await chainClocks(flow);
    const wanted = BigInt(margin ?? settlementMargin(clocks.claimWindow) + 1);
    const deadline = clocks.ethereumNow + BigInt(flow.deployment.ethereum.retireDeadlineSeconds);
    const spare = BigInt(clocks.solanaNow) + BigInt(clocks.claimWindow) - deadline;
    if (spare < wanted) throw new Error(`A retirement prepared now would leave ${spare}s before the earliest settlement, not ${wanted}s: anvil's clock is ahead of Solana's.`);
  }, 30_000);
}
