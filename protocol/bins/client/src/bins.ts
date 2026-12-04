// Client for the Bitkoko Bins Protocol, built on the committed IDL (../../idl/bitkoko_bins.json).
// Every instruction is sent with its actor as fee payer and signer, matching the program's rule
// that the owner of a retired asset signs, pays and receives the reward (spec §2).
//
// A `BinsClient` works only against a deployment it was given (`Deployment`): before it builds any
// instruction or reads any account, it checks the cluster, the program, the IDL version and the
// executable's hash, and it rechecks the hash whenever the program data shows an upgrade. Unknown
// deployments fail closed. Signing is up to the caller: a keypair in scripts, a wallet in a browser
// (`TransactionSigner`). This module runs in Node and in a browser; `node.ts` holds what needs the
// file system.

import * as anchor from "@coral-xyz/anchor";
import { AnchorProvider, Program, type IdlAccounts } from "@coral-xyz/anchor";
import {
  TokenStandard,
  convertMasterEditionV1ToV2,
  getMetadataAccountDataSerializer,
  mplTokenMetadata,
} from "@metaplex-foundation/mpl-token-metadata";
import { publicKey as umiPublicKey, unwrapOption } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { toWeb3JsInstruction } from "@metaplex-foundation/umi-web3js-adapters";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  AccountLayout,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  unpackMint,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { Buffer } from "buffer";
import idlJson from "../../idl/bitkoko_bins.json" with { type: "json" };
import { emptyAssetSignerIxs } from "./assetSigner.js";
import type { BitkokoBins } from "./bitkoko_bins.js";

export const MPL_CORE_PROGRAM_ID = new PublicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
export const TOKEN_METADATA_PROGRAM_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const SYSVAR_INSTRUCTIONS_ID = new PublicKey("Sysvar1nstructions1111111111111111111111111");
export const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

const IDL = idlJson as unknown as BitkokoBins;
// BN is a named export of Anchor's browser build, but only on the default export of its CommonJS
// build as Node loads it.
const BN: typeof anchor.BN =
  (anchor as unknown as { BN?: typeof anchor.BN }).BN ?? (anchor as unknown as { default: { BN: typeof anchor.BN } }).default.BN;

export const PROGRAM_ID = new PublicKey(IDL.address);

export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const TESTNET_GENESIS_HASH = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";

/** The interface version of the committed IDL; a deployment must declare the same. */
export const IDL_VERSION: string = IDL.metadata.version;

/**
 * One deployment this client may build transactions for. Everything is checked against the chain
 * before any instruction is built (see `BinsClient`).
 */
export interface Deployment {
  /** For messages, for example "devnet v0.3". */
  name: string;
  /** The cluster, by genesis hash. */
  genesisHash: string;
  /** Must also be the address in the committed IDL, which this client's instructions use. */
  programId: PublicKey;
  /**
   * sha256 of the deployed executable with trailing zero bytes removed, in hex: what
   * `solana-verify get-program-hash` prints for the program and `get-executable-hash` for the
   * verifiable build's `.so`.
   */
  executableHash: string;
  /**
   * The upgrade authority the deployment must have: the upgrade multisig's vault, or null once
   * the program is immutable. Left undefined only for a local validator.
   */
  upgradeAuthority?: PublicKey | null;
  /** The IDL version the deployed program speaks (`IDL_VERSION` of the client released with it). */
  idlVersion: string;
}

/**
 * The deployments this client supports. A client refuses any other: an unknown program ID, cluster,
 * executable or upgrade authority fails closed. Each entry's hash is of the exact bytes its tests passed on.
 * A mainnet entry also needs the program reviewed and a verifiable build (`solana-verify build --arch v3
 * --library-name bitkoko_bins`, then `get-executable-hash` on the `.so`); a devnet one may be native.
 */
export const SUPPORTED_DEPLOYMENTS: Deployment[] = [
  {
    // v0.4 (amendment A4) built for SBPF v3, 2026-12-03: the verifiable build (`solana-verify build --arch v3`, image
    // 4.3.0), the bytes the program tests passed on. Devnet only: a mainnet entry comes from the same verifiable build,
    // with D8's multisig as its authority.
    name: "devnet v0.4 (SBPF v3)",
    genesisHash: DEVNET_GENESIS_HASH,
    programId: new PublicKey("FE3CNRov5qb3CjRWmAASJgRbaxdVUhd6a2XY8ZK2hoVN"),
    executableHash: "e0b879d875afee12817c21566d3fa4cb691dcbbdae597a2ca2976562a490b70b",
    upgradeAuthority: new PublicKey("Arqm7azG3WdMqZRfGTwgSDznu9H29xQzHH9aU6SqAaaW"),
    idlVersion: IDL_VERSION,
  },
];

/**
 * Deployments known to run an older interface (amendment A2 changed the permit accounts and
 * `init_config`; D2 Part 1 and the step 5v fixes changed `redeem_bin`, `activate_bin` and the Bin
 * layout), by genesis hash. Only for a clearer refusal: unknown deployments are refused anyway.
 */
export const INCOMPATIBLE_DEPLOYMENTS: Record<string, string[]> = {
  [DEVNET_GENESIS_HASH]: [
    "Bzna2dFEFjDgXctN5PwjjSaNXZb9goL12A76Qg8ubNYF", // v0.4, the browser-wallet rehearsal's; its one Bin was redeemed
    "5RELw2jm4R7UYnw4HK55ok5jZ4Wpok3hpj7f9hWw3hsc", // v0.4, step 5bl's run; its one Bin was redeemed
    "3xBL89ygGEZoZFRKvP98Ceffss5pwqmQESGGBoQAd3xn", // v0.3 (A3), step 5x verifiable build; its one Bin was redeemed
    "QZX5VuCSnd5pxxkqWdz3E9C1no1YaLkTH1qNzzEE5hb", // v0.2, step 5n build
    "85s8wnqevXcNN3iJHxvF2Jhd8LRbyg655SgmjKcuWZwK", // v0.1
    "88JSHtfqPS87pCfooie1qceHnYL8Hx1A2iTGnRNA5Yya", // v0
  ],
};

/** `UpgradeableLoaderState::ProgramData`'s header: tag, slot, `Option<Pubkey>` authority. */
const PROGRAM_DATA_HEADER = 45;

/** sha256 through Web Crypto, so the same code runs in a browser. */
async function sha256Bytes(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return Buffer.from(await sha256Bytes(bytes)).toString("hex");
}

/** Domain separator of the Bin's history hash chain (§6); `HISTORY_DOMAIN` in the program. */
const HISTORY_DOMAIN = Buffer.from("bitkoko-bins-v1");

/**
 * The program's own message for a failed transaction, from its logs ("Error Message: ..."), or
 * the first failing program log line. Undefined if the logs name none.
 */
export function programError(logs: string[]): string | undefined {
  // The System Program refusing to create an account that exists: a receipt or redemption record.
  if (logs.some((line) => line.includes("already in use"))) return "This was already done: its on-chain record exists";
  for (const line of logs) {
    const anchorError = line.match(/Error Code: (\w+)\. Error Number: \d+\. Error Message: (.*?)\.?$/);
    if (anchorError) return `${anchorError[2]} (${anchorError[1]})`;
  }
  return logs.find((line) => /failed: /.test(line))?.replace(/^Program \w+ failed: /, "");
}

/** The executable hash of a program's bytes: sha256 with trailing zero bytes removed (solana-verify). */
export async function executableHash(executable: Uint8Array): Promise<string> {
  let end = executable.length;
  while (end > 0 && executable[end - 1] === 0) end--;
  return sha256Hex(executable.subarray(0, end));
}

/** What the loader records about an upgradeable program right now. */
export interface ProgramState {
  programData: PublicKey;
  /** The slot of the last deploy or upgrade. */
  slot: bigint;
  upgradeAuthority: PublicKey | null;
}

/** Reads the program account and its program data header (45 bytes, not the executable). */
export async function readProgramState(connection: Connection, programId: PublicKey): Promise<ProgramState> {
  const program = await connection.getAccountInfo(programId, "confirmed");
  if (!program) throw new Error(`no program is deployed at ${programId.toBase58()} on this cluster`);
  if (!program.owner.equals(UPGRADEABLE_LOADER_ID) || !program.executable || program.data.readUInt32LE(0) !== 2) {
    throw new Error(`${programId.toBase58()} is not an upgradeable program`);
  }
  const programData = new PublicKey(program.data.subarray(4, 36));
  const header = await connection.getAccountInfo(programData, { commitment: "confirmed", dataSlice: { offset: 0, length: PROGRAM_DATA_HEADER } });
  if (!header?.owner.equals(UPGRADEABLE_LOADER_ID) || header.data.length < PROGRAM_DATA_HEADER || header.data.readUInt32LE(0) !== 3) {
    throw new Error(`unexpected program data at ${programData.toBase58()}`);
  }
  return {
    programData,
    slot: header.data.readBigUInt64LE(4),
    upgradeAuthority: header.data[12] === 1 ? new PublicKey(header.data.subarray(13, 45)) : null,
  };
}

/** The executable hash of what is deployed at `programData` now. */
export async function deployedExecutableHash(connection: Connection, programData: PublicKey): Promise<string> {
  const account = await connection.getAccountInfo(programData, "confirmed");
  if (!account) throw new Error(`no program data at ${programData.toBase58()}`);
  return executableHash(account.data.subarray(PROGRAM_DATA_HEADER));
}

export function isLocalEndpoint(url: string): boolean {
  const host = new URL(url).hostname;
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

/**
 * The supported deployment for this cluster and program, or an error: unknown deployments fail
 * closed, with a specific message for the old devnet programs.
 */
export async function findDeployment(connection: Connection, programId: PublicKey = PROGRAM_ID): Promise<Deployment> {
  const genesis = await connection.getGenesisHash();
  const id = programId.toBase58();
  const found = SUPPORTED_DEPLOYMENTS.find((d) => d.genesisHash === genesis && d.programId.toBase58() === id);
  if (found) return found;
  if (INCOMPATIBLE_DEPLOYMENTS[genesis]?.includes(id)) {
    throw new Error(
      `${id} on this cluster runs an older Bins interface than this client (before amendment A2, D2 Part 1 and ` +
        "the step 5v fixes). Deploy the current program under a new ID and add it to SUPPORTED_DEPLOYMENTS.",
    );
  }
  throw new Error(`${id} on the cluster with genesis ${genesis} is not a supported Bins deployment; refusing.`);
}

/**
 * A deployment on a local validator, for development only: `executableHash` is the hash of the
 * build under test (`node.ts` reads it from `target/deploy/bitkoko_bins.so`). Refuses any endpoint
 * that is not this machine and any public cluster.
 */
export async function localValidatorDeployment(connection: Connection, executableHash: string): Promise<Deployment> {
  if (!isLocalEndpoint(connection.rpcEndpoint)) throw new Error(`${connection.rpcEndpoint} is not a local validator`);
  const genesis = await connection.getGenesisHash();
  if ([MAINNET_GENESIS_HASH, DEVNET_GENESIS_HASH, TESTNET_GENESIS_HASH].includes(genesis)) {
    throw new Error("a local deployment cannot be on a public cluster");
  }
  return { name: "local validator", genesisHash: genesis, programId: PROGRAM_ID, executableHash, idlVersion: IDL_VERSION };
}

/** A permit's state as `latestPermit` and `latestTokenPermit` report it (§4.3). */
export type PermitStatus = "absent" | "valid" | "revoked" | "used";
export type PermitAccount = IdlAccounts<BitkokoBins>["permit"];
export type TokenPermitAccount = IdlAccounts<BitkokoBins>["tokenPermit"];

const SEED = Buffer.from("bins-v1");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A connection that spaces its HTTP requests at least `minIntervalMs` apart. The public devnet
 * RPC answers bursts with 429s, and web3.js gives up after a few retries.
 */
export function throttledConnection(url: string, minIntervalMs = 300): Connection {
  let next = 0;
  const throttledFetch = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const now = Date.now();
    const wait = Math.max(0, next - now);
    next = Math.max(now, next) + minIntervalMs;
    if (wait > 0) await sleep(wait);
    return fetch(input, init);
  };
  return new Connection(url, { commitment: "confirmed", fetch: throttledFetch as typeof fetch });
}

/**
 * Whoever signs for an actor in a browser: a wallet. Only `serialize()` of what it returns is used,
 * so a wallet that hands back its own copy of web3.js's `Transaction` works.
 */
export interface TransactionSigner {
  publicKey: PublicKey;
  signTransaction(transaction: Transaction): Promise<{ serialize(): Uint8Array }>;
}
/** A keypair (scripts) or a wallet (browser). */
export type Actor = Keypair | TransactionSigner;
const isKeypair = (actor: Actor): actor is Keypair => "secretKey" in actor;

/** Told as a transaction moves along, so a UI can report each stage separately (§6). */
export interface SendProgress {
  /** Called once the signed transaction is accepted by the RPC, before it is confirmed. */
  onSubmitted?(signature: string): void;
}

/**
 * Signs and sends instructions with the first signer as fee payer, then confirms by polling over
 * HTTP (no websocket, which public RPCs also rate-limit). Preflight simulation is on, so a
 * transaction the program rejects throws with its logs before anything is sent. At most one wallet
 * signs, first; keypairs sign after it, the transaction it returned. A wallet may change a
 * transaction before it signs (Phantom sets its own fee), which would undo a signature made before.
 */
export async function sendIxs(connection: Connection, ixs: TransactionInstruction[], signers: Actor[], progress?: SendProgress): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: signers[0].publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
  const keypairs = signers.filter(isKeypair);
  const wallets = signers.filter((signer): signer is TransactionSigner => !isKeypair(signer));
  if (wallets.length > 1) throw new Error("At most one wallet can sign a transaction here.");
  const signed = wallets.length === 1 ? await wallets[0].signTransaction(tx) : tx;
  if (keypairs.length > 0) {
    const partialSign = (signed as Partial<Pick<Transaction, "partialSign">>).partialSign;
    if (typeof partialSign !== "function") throw new Error("The wallet returned the transaction in a form a keypair cannot sign after it.");
    partialSign.apply(signed, keypairs);
  }
  // A human may take longer to approve than the blockhash lives. The RPC would refuse it anyway; this says so plainly.
  if (wallets.length === 1 && (await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) {
    throw new Error("The wallet's approval came after the transaction's blockhash expired (about a minute), so it was not sent. Run the action again.");
  }
  const signature = await connection.sendRawTransaction(signed.serialize(), { preflightCommitment: "confirmed" });
  progress?.onSubmitted?.(signature);
  for (;;) {
    const [status] = (await connection.getSignatureStatuses([signature])).value;
    if (status?.err) throw new Error(`transaction ${signature} failed: ${JSON.stringify(status.err)}`);
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return signature;
    if ((await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) {
      throw new Error(`transaction ${signature} expired before confirmation`);
    }
    await sleep(1_000);
  }
}

const MAX_TRANSACTION_BYTES = 1232;

/** True if `ixs`, signed by `payer` alone, fit in one legacy transaction with a compute-unit limit and price. */
export function fitsOneTransaction(ixs: TransactionInstruction[], payer: PublicKey): boolean {
  // With room for a compute-unit limit and price in front, where they are missing: the app's Gate puts both on every
  // transaction it sends (src/lib/compute-budget.ts), so that a wallet has no reason to add its own. Their sizes are fixed.
  const has = (kind: number) => ixs.some((ix) => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === kind);
  const room = [
    ...(has(2) ? [] : [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })]),
    ...(has(3) ? [] : [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 })]),
  ];
  const tx = new Transaction({ feePayer: payer, blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 0 }).add(...room, ...ixs);
  try {
    return tx.serializeMessage().length + 1 + 64 <= MAX_TRANSACTION_BYTES;
  } catch {
    return false; // too many accounts or bytes to even serialize
  }
}

/** Splits `ixs` in order into transactions that each fit; a compute-limit instruction leads each. */
function batchesThatFit(ixs: TransactionInstruction[], payer: PublicKey): TransactionInstruction[][] {
  const limit = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });
  const moves = ixs.filter((ix) => !ix.programId.equals(ComputeBudgetProgram.programId));
  const batches: TransactionInstruction[][] = [];
  let batch: TransactionInstruction[] = [limit];
  for (const ix of moves) {
    if (fitsOneTransaction([...batch, ix], payer)) {
      batch.push(ix);
    } else {
      if (batch.length === 1) throw new Error("One instruction alone does not fit in a transaction.");
      batches.push(batch);
      batch = [limit, ix];
    }
  }
  if (batch.length > 1) batches.push(batch);
  return batches;
}

/** The loader that owns every upgradeable program and its program data account. */
export const UPGRADEABLE_LOADER_ID = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

/** A permit's revision as it appears in its seeds: 4 little-endian bytes. */
function revisionSeed(revision: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(revision);
  return bytes;
}

function pda(programId: PublicKey, ...seeds: (Buffer | PublicKey)[]): PublicKey {
  const bytes = seeds.map((s) => (s instanceof PublicKey ? s.toBuffer() : s));
  return PublicKey.findProgramAddressSync([SEED, ...bytes], programId)[0];
}

/** Token Metadata's own accounts for one NFT held in `token` (its PDAs, not this program's). */
export function tokenMetadataAddresses(mint: PublicKey, token: PublicKey) {
  const find = (...seeds: Buffer[]) =>
    PublicKey.findProgramAddressSync(
      [Buffer.from("metadata"), TOKEN_METADATA_PROGRAM_ID.toBuffer(), mint.toBuffer(), ...seeds],
      TOKEN_METADATA_PROGRAM_ID,
    )[0];
  return {
    metadata: find(),
    edition: find(Buffer.from("edition")),
    tokenRecord: find(Buffer.from("token_record"), token.toBuffer()),
  };
}

/** What a Token Metadata intake needs to know about the NFT, read from its metadata. */
export interface NftShape {
  programmable: boolean;
  /** The collection mint, if the NFT is a verified member of one. */
  verifiedCollection: PublicKey | null;
  /**
   * Set when the master edition is the original `MasterEditionV1` and the metadata records no
   * token standard: Token Metadata cannot burn it as it is, so its V1 printing mints are needed to
   * convert it to V2 first (spec §4.7).
   */
  convertV1?: { printingMint: PublicKey; oneTimeAuth: PublicKey };
}

/** Token Metadata's account key for the original master edition, which had printing mints. */
const MASTER_EDITION_V1_KEY = 2;

/** The addresses of one Bin's accounts (spec §2). */
export class BinAddresses {
  readonly config: PublicKey;
  readonly bin: PublicKey;
  readonly campaign: PublicKey;
  readonly redemption: PublicKey;

  constructor(
    readonly programId: PublicKey,
    readonly binAsset: PublicKey,
  ) {
    this.config = pda(programId, Buffer.from("config"));
    this.bin = pda(programId, Buffer.from("bin"), binAsset);
    this.campaign = pda(programId, Buffer.from("campaign"), this.bin);
    this.redemption = pda(programId, Buffer.from("redemption"), this.bin);
  }

  reserve(mint: PublicKey): PublicKey {
    return getAssociatedTokenAddressSync(mint, this.campaign, true);
  }

  /** Revision `revision` of the permit for `source` (§4.3); `create_permit` issues revision 0. */
  permit(source: PublicKey, revision = 0): PublicKey {
    return pda(this.programId, Buffer.from("permit"), this.campaign, source, revisionSeed(revision));
  }

  /** A Core asset's or Token Metadata NFT's receipt (source = asset or NFT mint). */
  receipt(source: PublicKey): PublicKey {
    return pda(this.programId, Buffer.from("receipt"), source);
  }

  /** §4.8: revision `revision` of the token permit for one owner and mint. */
  tokenPermit(mint: PublicKey, owner: PublicKey, revision = 0): PublicKey {
    return pda(this.programId, Buffer.from("token-permit"), this.campaign, mint, owner, revisionSeed(revision));
  }

  /** The program's program data account, which records its upgrade authority. */
  programData(): PublicKey {
    return PublicKey.findProgramAddressSync([this.programId.toBuffer()], UPGRADEABLE_LOADER_ID)[0];
  }

  tokenReceipt(tokenPermit: PublicKey): PublicKey {
    return pda(this.programId, Buffer.from("token-receipt"), tokenPermit);
  }
}

/** Options of an intake sent through the client. */
export interface IntakeOptions {
  /** Core assets only: leave what cannot be moved out of the asset's signer (see assetSigner.ts). */
  leaveBehind?: boolean;
  /**
   * The exact permit the owner approved. Pass the address that was previewed, so that an intake
   * prepared for those terms can never take a later revision's (§4.3). Default: the latest valid one.
   */
  permit?: PublicKey;
  progress?: SendProgress;
}

export type RetirementReceiptAccount = IdlAccounts<BitkokoBins>["retirementReceipt"];

/** The outcome of simulating a transaction before anyone signs it (`BinsClient.preview`). */
export interface Preview {
  /** False if the program would reject it now; `error` then says why. */
  ok: boolean;
  error?: string;
  /** The network fee, in lamports. */
  fee: number;
  /**
   * The payer's SOL change apart from the fee, in lamports: rent refunded and SOL that moves to
   * the payer, less rent paid for new accounts.
   */
  otherChange: number;
}

/** How long a passing deployment check is reused (see `BinsClient.ready`). */
const READY_TTL_MS = 5_000;

/** What a redemption would take now (§4.6), as `BinsClient.redemptionQuote` reads it. */
export interface RedemptionQuote {
  /** True only when a redemption can succeed with enough tokens: the quote is actionable. */
  open: boolean;
  /** The Bin's recorded cost: C before the close, the supply left after it. */
  originalCampaignAmount: bigint;
  /**
   * Supply less the reserve, read in one request; null unless `open`. Once redemption is open it
   * can only fall. Pass it as `maxTokensToBurn`.
   */
  tokensRequiredNow: bigint | null;
  /** Why the quote is not actionable, when it is not. */
  reason?: string;
}

export class BinsClient {
  /** Private: every use goes through `ready()`, so nothing is built for an unchecked deployment. */
  private readonly program: Program<BitkokoBins>;
  readonly at: BinAddresses;
  /** Set once the executable hash matched, for the program data state it matched at. */
  private verified?: { slot: bigint; upgradeAuthority: string | null };
  private genesis?: Promise<string>;

  constructor(
    readonly connection: Connection,
    readonly binAsset: PublicKey,
    readonly mint: PublicKey,
    readonly deployment: Deployment,
  ) {
    // Anchor wants a wallet to build instructions; nothing is ever signed with this one. (Anchor's
    // own `Wallet` class exists only in its Node build.)
    const noWallet = {
      publicKey: Keypair.generate().publicKey,
      signTransaction: async <T>(transaction: T) => transaction,
      signAllTransactions: async <T>(transactions: T[]) => transactions,
    };
    const provider = new AnchorProvider(connection, noWallet as ConstructorParameters<typeof AnchorProvider>[1], {});
    this.program = new Program<BitkokoBins>(IDL, provider);
    this.at = new BinAddresses(this.program.programId, binAsset);
  }

  /** A passing check, shared by calls that overlap or follow within `READY_TTL_MS`. */
  private readyCheck?: { at: number; promise: Promise<void> };

  /**
   * Checks the deployment before anything is built or read: the cluster, the program ID and IDL
   * version, the upgrade authority, and the executable's hash. The program data's header is read
   * again whenever the last check is older than `READY_TTL_MS`, and calls that overlap share one
   * check, so a page that reads a dozen accounts at once costs two requests, not two dozen. The
   * whole executable is hashed again whenever its slot or authority changed, so an upgrade to
   * anything but the expected build fails closed within that window. An upgrade between building
   * and executing a transaction is out of a client's reach: the D8 time lock makes one visible
   * days ahead. A failed check is never kept.
   */
  ready(): Promise<void> {
    const now = Date.now();
    if (this.readyCheck && now - this.readyCheck.at < READY_TTL_MS) return this.readyCheck.promise;
    const promise = this.checkDeployment();
    this.readyCheck = { at: now, promise };
    promise.catch(() => {
      if (this.readyCheck?.promise === promise) this.readyCheck = undefined;
    });
    return promise;
  }

  private async checkDeployment(): Promise<void> {
    const d = this.deployment;
    const id = this.program.programId;
    if (!d.programId.equals(id)) throw new Error(`deployment "${d.name}" is ${d.programId.toBase58()}, but this client's IDL is ${id.toBase58()}`);
    if (d.idlVersion !== IDL_VERSION) throw new Error(`deployment "${d.name}" speaks IDL ${d.idlVersion}, this client ${IDL_VERSION}`);
    this.genesis ??= this.connection.getGenesisHash();
    const genesis = await this.genesis.catch((e) => {
      this.genesis = undefined;
      throw e;
    });
    if (genesis !== d.genesisHash) throw new Error(`deployment "${d.name}" is not on this cluster (genesis ${genesis})`);
    const state = await readProgramState(this.connection, id);
    if (!state.programData.equals(this.at.programData())) throw new Error(`unexpected program data for ${id.toBase58()}`);
    const authority = state.upgradeAuthority?.toBase58() ?? null;
    if (d.upgradeAuthority !== undefined && authority !== (d.upgradeAuthority?.toBase58() ?? null)) {
      throw new Error(`deployment "${d.name}": the upgrade authority is ${authority ?? "none"}, expected ${d.upgradeAuthority?.toBase58() ?? "none"}`);
    }
    if (this.verified?.slot === state.slot && this.verified.upgradeAuthority === authority) return;
    this.verified = undefined;
    const hash = await deployedExecutableHash(this.connection, state.programData);
    if (hash !== d.executableHash) {
      throw new Error(`deployment "${d.name}": the deployed executable ${hash} is not the supported build ${d.executableHash}; refusing`);
    }
    this.verified = { slot: state.slot, upgradeAuthority: authority };
  }

  /** The instruction builders, after `ready()`. */
  private async methods() {
    await this.ready();
    return this.program.methods;
  }

  /** The account fetchers, after `ready()`. */
  async accounts() {
    await this.ready();
    return this.program.account;
  }

  /** Sends through `sendIxs` after checking the deployment. */
  async send(ixs: TransactionInstruction[], signers: Actor[], progress?: SendProgress): Promise<string> {
    await this.ready();
    return sendIxs(this.connection, ixs, signers, progress);
  }

  /** The client for the deployment's one Bin, found through its config; null before activation. */
  static async open(connection: Connection, deployment: Deployment): Promise<BinsClient | null> {
    const probe = new BinsClient(connection, PublicKey.default, PublicKey.default, deployment);
    const accounts = await probe.accounts();
    const config = await accounts.config.fetchNullable(probe.at.config);
    if (!config || config.bin.equals(PublicKey.default)) return null;
    const bin = await accounts.bin.fetch(config.bin);
    return new BinsClient(connection, bin.asset, config.rewardMint, deployment);
  }

  /**
   * §4.2: signed by the program's upgrade authority (on mainnet, the upgrade multisig's vault in a
   * Squads vault transaction), which pays and names `admin`, a different key (D8).
   */
  async initConfigIx(authority: PublicKey, admin: PublicKey): Promise<TransactionInstruction> {
    return (await this.methods())
      .initConfig(admin)
      .accountsStrict({
        authority,
        config: this.at.config,
        rewardMint: this.mint,
        program: this.program.programId,
        programData: this.at.programData(),
        systemProgram: SystemProgram.programId,
      })
      .instruction();
  }

  async initConfig(authority: Keypair, admin: PublicKey): Promise<string> {
    return this.send([await this.initConfigIx(authority.publicKey, admin)], [authority]);
  }

  /**
   * The latest revision of the permit for `source` (§4.3) and its status. Show its terms before
   * the owner approves an intake: the intake names this exact permit, so if the admin replaces it
   * meanwhile, the intake fails instead of taking the new terms. An address counts as a revision
   * only if this program owns it and it decodes as this source's permit at that revision; lamports
   * sent to an address make nothing a permit. "absent" means no revision exists (revision 0).
   */
  async latestPermit(source: PublicKey) {
    return this.latestRevision(
      "permit",
      (revision) => this.at.permit(source, revision),
      (permit: PermitAccount) => permit.campaign.equals(this.at.campaign) && permit.sourceAsset.equals(source),
    );
  }

  /** The latest revision of `owner`'s token permit for `mint` (§4.8), as `latestPermit`. */
  async latestTokenPermit(mint: PublicKey, owner: PublicKey) {
    return this.latestRevision(
      "tokenPermit",
      (revision) => this.at.tokenPermit(mint, owner, revision),
      (permit: TokenPermitAccount) => permit.campaign.equals(this.at.campaign) && permit.mint.equals(mint) && permit.owner.equals(owner),
    );
  }

  private async latestRevision<T extends { revision: number; used: boolean; revoked: boolean }>(
    kind: "permit" | "tokenPermit", // Anchor's coder names accounts in camelCase
    address: (revision: number) => PublicKey,
    identity: (permit: T) => boolean,
  ): Promise<{ address: PublicKey; revision: number; status: PermitStatus; permit: T | null }> {
    await this.ready();
    let latest: { address: PublicKey; revision: number; status: PermitStatus; permit: T | null } = {
      address: address(0),
      revision: 0,
      status: "absent",
      permit: null,
    };
    for (let revision = 0; ; revision++) {
      const candidate = address(revision);
      const info = await this.connection.getAccountInfo(candidate, "confirmed");
      if (!info?.owner.equals(this.program.programId)) return latest;
      let permit: T;
      try {
        permit = this.program.coder.accounts.decode<T>(kind, info.data); // checks the discriminator
      } catch {
        return latest;
      }
      if (permit.revision !== revision || !identity(permit)) return latest;
      const status: PermitStatus = permit.used ? "used" : permit.revoked ? "revoked" : "valid";
      latest = { address: candidate, revision, status, permit };
    }
  }

  /** The latest permit's address for an intake, refusing before anything is signed if it cannot pay. */
  private async usablePermit(lookup: Promise<{ address: PublicKey; revision: number; status: PermitStatus }>, what: string): Promise<PublicKey> {
    const { address, revision, status } = await lookup;
    if (status !== "valid") {
      throw new Error(status === "absent" ? `no permit for ${what}` : `the latest permit for ${what} (revision ${revision}) is ${status}`);
    }
    return address;
  }

  /** §4.3: revokes revision `revision` of `source`'s permit and issues the next one with new terms. */
  async replacePermitIx(
    admin: PublicKey,
    source: PublicKey,
    revision: number,
    owner: PublicKey,
    reward: number,
    deadline: number,
    termsHash: number[],
  ): Promise<TransactionInstruction> {
    return (await this.methods())
      .replacePermit(owner, new BN(reward), new BN(deadline), termsHash)
      .accountsStrict({
        admin,
        config: this.at.config,
        bin: this.at.bin,
        campaign: this.at.campaign,
        sourceAsset: source,
        oldPermit: this.at.permit(source, revision),
        permit: this.at.permit(source, revision + 1),
        systemProgram: SystemProgram.programId,
      })
      .instruction();
  }

  /** §4.3: revokes an unused permit (either kind's address works with its own instruction). */
  async revokePermitIx(admin: PublicKey, permit: PublicKey): Promise<TransactionInstruction> {
    return (await this.methods()).revokePermit().accountsStrict({ admin, config: this.at.config, permit }).instruction();
  }

  /** §4.8: revokes revision `revision` of a token permit and issues the next, same mint and owner. */
  async replaceTokenPermitIx(
    admin: PublicKey,
    junkMint: PublicKey,
    owner: PublicKey,
    revision: number,
    amount: bigint,
    reward: number,
    deadline: number,
    termsHash: number[],
  ): Promise<TransactionInstruction> {
    return (await this.methods())
      .replaceTokenPermit(new BN(amount.toString()), new BN(reward), new BN(deadline), termsHash)
      .accountsStrict({
        admin,
        config: this.at.config,
        bin: this.at.bin,
        campaign: this.at.campaign,
        mint: junkMint,
        oldPermit: this.at.tokenPermit(junkMint, owner, revision),
        permit: this.at.tokenPermit(junkMint, owner, revision + 1),
        systemProgram: SystemProgram.programId,
      })
      .instruction();
  }

  async revokeTokenPermitIx(admin: PublicKey, permit: PublicKey): Promise<TransactionInstruction> {
    return (await this.methods()).revokeTokenPermit().accountsStrict({ admin, config: this.at.config, permit }).instruction();
  }

  /**
   * The collection the Bin's asset is a member of, or null for a bare asset. A member of a sealed
   * collection (the migrated-artwork profile) moves only with its collection's account, which the
   * program checks against the asset. Core's asset layout: key (1), owner (32), then the update
   * authority's tag (0 none, 1 address, 2 collection) and its key.
   */
  async binCollection(): Promise<PublicKey | null> {
    const info = await this.connection.getAccountInfo(this.binAsset, "confirmed");
    if (!info) throw new Error(`the Bin's asset ${this.binAsset.toBase58()} does not exist`);
    return info.data[33] === 2 ? new PublicKey(info.data.subarray(34, 66)) : null;
  }

  /**
   * Refuses to send the Bin anywhere but a wallet. The program refuses this deployment's own addresses and the programs it
   * calls (§4.6); any other program, token account or mint would take the Bin and could not move it on (Grok's audit of
   * 14fd3f1, L-3). A wallet, a multisig's vault included, is the system program's and holds no data, or has no account yet.
   */
  private async requireWallet(address: PublicKey, role: string): Promise<void> {
    const account = await this.connection.getAccountInfo(address, "confirmed");
    if (account === null || (!account.executable && account.data.length === 0 && account.owner.equals(SystemProgram.programId))) return;
    throw new Error(`${role} ${address.toBase58()} is ${account.executable ? "a program" : "an account a program owns"}, not a wallet: the artwork could never be moved out of it again`);
  }

  /**
   * §3. `recovery` receives the Bin if no token is ever outstanding again (§4.5, §4.9); it is
   * fixed here and disclosed in `BinActivated`. The depositor, the admin, unless another is named.
   */
  async activateIx(admin: PublicKey, cost: number, termsHash: number[], closeAfter: number, recovery: PublicKey = admin): Promise<TransactionInstruction> {
    await this.requireWallet(recovery, "the recovery recipient");
    return (await this.methods())
      .activateBin(new BN(cost), termsHash, new BN(closeAfter), recovery)
      .accountsStrict({
        admin,
        config: this.at.config,
        asset: this.binAsset,
        bin: this.at.bin,
        campaign: this.at.campaign,
        rewardMint: this.mint,
        reserve: this.at.reserve(this.mint),
        mplCoreProgram: MPL_CORE_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        binCollection: await this.binCollection(),
      })
      .instruction();
  }

  async activate(admin: Keypair, cost: number, termsHash: number[], closeAfter: number, recovery: PublicKey = admin.publicKey): Promise<string> {
    return this.send([await this.activateIx(admin.publicKey, cost, termsHash, closeAfter, recovery)], [admin]);
  }

  async createPermitIx(admin: PublicKey, source: PublicKey, owner: PublicKey, reward: number, deadline: number, termsHash: number[]): Promise<TransactionInstruction> {
    return (await this.methods())
      .createPermit(owner, new BN(reward), new BN(deadline), termsHash)
      .accountsStrict({
        admin,
        config: this.at.config,
        bin: this.at.bin,
        campaign: this.at.campaign,
        sourceAsset: source,
        permit: this.at.permit(source),
        systemProgram: SystemProgram.programId,
      })
      .instruction();
  }

  async createPermit(
    admin: Keypair,
    source: PublicKey,
    owner: PublicKey,
    reward: number,
    deadline: number,
    termsHash: number[],
  ): Promise<string> {
    return this.send([await this.createPermitIx(admin.publicKey, source, owner, reward, deadline, termsHash)], [admin]);
  }

  /**
   * §4.4. `permit` defaults to the latest revision for `source` (`latestPermit`), which must be
   * valid: an absent, used or revoked permit is refused here, before anything is signed.
   */
  async retireIx(owner: PublicKey, source: PublicKey, permit?: PublicKey): Promise<TransactionInstruction> {
    return (await this.methods())
      .retireAndReward()
      .accountsStrict({
        owner,
        config: this.at.config,
        bin: this.at.bin,
        campaign: this.at.campaign,
        permit: permit ?? (await this.usablePermit(this.latestPermit(source), source.toBase58())),
        sourceAsset: source,
        receipt: this.at.receipt(source),
        rewardMint: this.mint,
        reserve: this.at.reserve(this.mint),
        ownerToken: getAssociatedTokenAddressSync(this.mint, owner),
        mplCoreProgram: MPL_CORE_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
  }

  /**
   * §4.1: the Core intake, preceded by moving everything the asset's signer holds to the owner
   * (see assetSigner.ts). Just the intake when the signer is empty.
   */
  async retireIxs(owner: PublicKey, source: PublicKey, options: IntakeOptions = {}): Promise<TransactionInstruction[]> {
    const empty = await emptyAssetSignerIxs(this.connection, source, owner, options);
    const intake = await this.retireIx(owner, source, options.permit);
    return empty.length === 0 ? [intake] : [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...empty, intake];
  }

  /**
   * Retires a Core asset, emptying its signer first. Throws if something in the signer cannot be
   * moved, unless `options.leaveBehind` is set (see assetSigner.ts). When the moves and the intake
   * do not fit in one transaction, the moves go first in transactions of their own, then the
   * intake with anything that reached the signer in the meantime.
   */
  async retire(owner: Actor, source: PublicKey, options: IntakeOptions = {}): Promise<string> {
    let ixs = await this.retireIxs(owner.publicKey, source, options);
    for (let attempt = 0; !fitsOneTransaction(ixs, owner.publicKey); attempt++) {
      if (attempt === 3) throw new Error(`The asset signer of ${source.toBase58()} keeps refilling; not retiring.`);
      const batches = batchesThatFit(ixs.slice(0, -1), owner.publicKey);
      for (const batch of batches) await this.send(batch, [owner]);
      console.log(`  emptied the asset signer of ${source.toBase58()} first, in ${batches.length} transaction(s) of its own`);
      ixs = await this.retireIxs(owner.publicKey, source, options);
    }
    return this.send(ixs, [owner], options.progress);
  }

  /**
   * The transactions `retire` would send for this asset now, in order, as instruction lists: one when the
   * moves and the intake fit together, otherwise the moves in transactions of their own and then the
   * intake alone. For showing them, or binding an approval to them, before anything is signed.
   */
  async retireBatches(owner: PublicKey, source: PublicKey, options: IntakeOptions = {}): Promise<TransactionInstruction[][]> {
    const ixs = await this.retireIxs(owner, source, options);
    if (fitsOneTransaction(ixs, owner)) return [ixs];
    return [...batchesThatFit(ixs.slice(0, -1), owner), [ixs[ixs.length - 1]]];
  }

  /** Reads an NFT's metadata to learn whether it is a pNFT and its verified collection. */
  async nftShape(nftMint: PublicKey): Promise<NftShape> {
    const { metadata } = tokenMetadataAddresses(nftMint, PublicKey.default);
    const info = await this.connection.getAccountInfo(metadata);
    if (!info) throw new Error(`${nftMint.toBase58()} has no Token Metadata metadata`);
    const [data] = getMetadataAccountDataSerializer().deserialize(info.data);
    const collection = unwrapOption(data.collection);
    const standard = unwrapOption(data.tokenStandard);
    const shape: NftShape = {
      programmable: standard === TokenStandard.ProgrammableNonFungible,
      verifiedCollection: collection?.verified ? new PublicKey(collection.key) : null,
    };
    if (standard !== null) return shape;

    // No recorded token standard: Token Metadata works it out from the master edition, and cannot
    // for a V1 one. Its ConvertMasterEditionV1ToV2 needs no signature but only works while both
    // printing mints have no supply.
    const { edition } = tokenMetadataAddresses(nftMint, PublicKey.default);
    const editionData = (await this.connection.getAccountInfo(edition))?.data;
    if (editionData?.[0] !== MASTER_EDITION_V1_KEY) return shape;
    // Key, supply (u64), max supply (Option<u64>), printing mint, one-time authorization mint.
    const mints = 1 + 8 + (editionData[9] === 1 ? 9 : 1);
    const printingMint = new PublicKey(editionData.subarray(mints, mints + 32));
    const oneTimeAuth = new PublicKey(editionData.subarray(mints + 32, mints + 64));
    const [printing, authorization] = await this.connection.getMultipleAccountsInfo([printingMint, oneTimeAuth]);
    const outstanding = [
      ["printing mint", printingMint, printing],
      ["one-time printing authorization mint", oneTimeAuth, authorization],
    ] as const;
    for (const [what, address, account] of outstanding) {
      const supply = account ? unpackMint(address, account).supply : 0n;
      if (supply > 0n) {
        throw new Error(
          `${nftMint.toBase58()} has a V1 master edition and no recorded token standard, so Token Metadata cannot ` +
            `burn it until it is converted to V2, and the conversion needs the supply of its ${what} ` +
            `${address.toBase58()} (now ${supply}) to be zero. Whoever holds those tokens must burn them first.`,
        );
      }
    }
    return { ...shape, convertV1: { printingMint, oneTimeAuth } };
  }

  /**
   * §4.7: retire a Token Metadata NFT or pNFT held in the owner's associated token account.
   * Pass `shape` to skip reading the metadata (for example to simulate after it is burned). This
   * is the intake alone; `retireNftIxs` adds the V1 conversion an NFT may need first.
   */
  async retireNftIx(owner: PublicKey, nftMint: PublicKey, shape?: NftShape, permit?: PublicKey): Promise<TransactionInstruction> {
    const { programmable, verifiedCollection } = shape ?? (await this.nftShape(nftMint));
    const nftToken = getAssociatedTokenAddressSync(nftMint, owner);
    const tm = tokenMetadataAddresses(nftMint, nftToken);
    return (await this.methods())
      .retireMetadataNftAndReward()
      .accountsStrict({
        owner,
        config: this.at.config,
        bin: this.at.bin,
        campaign: this.at.campaign,
        permit: permit ?? (await this.usablePermit(this.latestPermit(nftMint), nftMint.toBase58())),
        nftMint,
        nftToken,
        metadata: tm.metadata,
        edition: tm.edition,
        tokenRecord: programmable ? tm.tokenRecord : null,
        collectionMetadata: verifiedCollection ? tokenMetadataAddresses(verifiedCollection, PublicKey.default).metadata : null,
        receipt: this.at.receipt(nftMint),
        rewardMint: this.mint,
        reserve: this.at.reserve(this.mint),
        ownerToken: getAssociatedTokenAddressSync(this.mint, owner),
        tokenMetadataProgram: TOKEN_METADATA_PROGRAM_ID,
        sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
  }

  /**
   * §4.7: the intake, preceded by Token Metadata's ConvertMasterEditionV1ToV2 when the NFT needs it
   * (see `NftShape.convertV1`). Both run in one transaction, so a failed intake undoes the
   * conversion.
   */
  async retireNftIxs(owner: PublicKey, nftMint: PublicKey, shape?: NftShape, permit?: PublicKey): Promise<TransactionInstruction[]> {
    const known = shape ?? (await this.nftShape(nftMint));
    const convert = known.convertV1
      ? convertMasterEditionV1ToV2(createUmi(this.connection.rpcEndpoint).use(mplTokenMetadata()), {
          masterEdition: umiPublicKey(tokenMetadataAddresses(nftMint, PublicKey.default).edition.toBase58()),
          oneTimeAuth: umiPublicKey(known.convertV1.oneTimeAuth.toBase58()),
          printingMint: umiPublicKey(known.convertV1.printingMint.toBase58()),
        })
          .getInstructions()
          .map(toWeb3JsInstruction)
      : [];
    return [...convert, await this.retireNftIx(owner, nftMint, known, permit)];
  }

  async retireNft(owner: Actor, nftMint: PublicKey, options: IntakeOptions = {}): Promise<string> {
    return this.send(await this.retireNftIxs(owner.publicKey, nftMint, undefined, options.permit), [owner], options.progress);
  }

  /** §4.8: `amount` is in the mint's raw units. */
  async createTokenPermitIx(
    admin: PublicKey,
    junkMint: PublicKey,
    owner: PublicKey,
    amount: bigint,
    reward: number,
    deadline: number,
    termsHash: number[],
  ): Promise<TransactionInstruction> {
    return (await this.methods())
      .createTokenPermit(owner, new BN(amount.toString()), new BN(reward), new BN(deadline), termsHash)
      .accountsStrict({
        admin,
        config: this.at.config,
        bin: this.at.bin,
        campaign: this.at.campaign,
        mint: junkMint,
        permit: this.at.tokenPermit(junkMint, owner),
        systemProgram: SystemProgram.programId,
      })
      .instruction();
  }

  async createTokenPermit(
    admin: Keypair,
    junkMint: PublicKey,
    owner: PublicKey,
    amount: bigint,
    reward: number,
    deadline: number,
    termsHash: number[],
  ): Promise<string> {
    return this.send([await this.createTokenPermitIx(admin.publicKey, junkMint, owner, amount, reward, deadline, termsHash)], [admin]);
  }

  /**
   * §4.8: burns the permit's amount from `sourceToken` (default: the owner's associated account).
   * `permit` defaults to the owner's latest revision for the mint (`latestTokenPermit`), which
   * must be valid.
   */
  async retireTokensIx(owner: PublicKey, junkMint: PublicKey, sourceToken?: PublicKey, permit?: PublicKey): Promise<TransactionInstruction> {
    permit ??= await this.usablePermit(this.latestTokenPermit(junkMint, owner), `${owner.toBase58()}'s ${junkMint.toBase58()}`);
    return (await this.methods())
      .retireTokensAndReward()
      .accountsStrict({
        owner,
        config: this.at.config,
        bin: this.at.bin,
        campaign: this.at.campaign,
        permit,
        mint: junkMint,
        sourceToken: sourceToken ?? getAssociatedTokenAddressSync(junkMint, owner),
        receipt: this.at.tokenReceipt(permit),
        rewardMint: this.mint,
        reserve: this.at.reserve(this.mint),
        ownerToken: getAssociatedTokenAddressSync(this.mint, owner),
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
  }

  async retireTokens(owner: Actor, junkMint: PublicKey, options: IntakeOptions = {}): Promise<string> {
    return this.send([await this.retireTokensIx(owner.publicKey, junkMint, undefined, options.permit)], [owner], options.progress);
  }

  /** §4.5. `recovery` is the Bin's recovery recipient, which receives it if no token is left. */
  async closeIx(caller: PublicKey, recovery: PublicKey): Promise<TransactionInstruction> {
    return (await this.methods())
      .closeCampaign()
      .accountsStrict({
        caller,
        config: this.at.config,
        bin: this.at.bin,
        campaign: this.at.campaign,
        rewardMint: this.mint,
        reserve: this.at.reserve(this.mint),
        binAsset: this.binAsset,
        recovery,
        mplCoreProgram: MPL_CORE_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        binCollection: await this.binCollection(),
      })
      .instruction();
  }

  async close(caller: Actor, recovery: PublicKey, progress?: SendProgress): Promise<string> {
    return this.send([await this.closeIx(caller.publicKey, recovery)], [caller], progress);
  }

  /**
   * §4.6: what a redemption would take now. The quote is actionable (`open`) only once redemption
   * is open (campaign closed, or every reward paid) and some token is outstanding; before that,
   * each intake raises the amount, so no number is offered. Supply and reserve come from one
   * request, so they are from the same slot.
   */
  async redemptionQuote(): Promise<RedemptionQuote> {
    const [bin, campaign] = [await this.bin(), await this.campaign()];
    const original = BigInt(bin.cost.toString());
    const closed = "closed" in campaign.status;
    if (!("active" in bin.status)) return { open: false, originalCampaignAmount: original, tokensRequiredNow: null, reason: "the Bin is no longer in the vault" };
    if (!closed && !campaign.unallocated.isZero()) {
      return { open: false, originalCampaignAmount: original, tokensRequiredNow: null, reason: "redemption opens when the campaign closes or every reward is paid" };
    }
    const [mintInfo, reserveInfo] = await this.connection.getMultipleAccountsInfo([this.mint, this.at.reserve(this.mint)], "confirmed");
    if (!mintInfo || !reserveInfo) throw new Error("the reward mint or the reserve is missing");
    const supply = unpackMint(this.mint, mintInfo).supply;
    const reserve = AccountLayout.decode(reserveInfo.data).amount;
    const outstanding = supply - reserve;
    if (outstanding === 0n) {
      return {
        open: false,
        originalCampaignAmount: original,
        tokensRequiredNow: null,
        reason: closed ? "no token is outstanding: the Bin can be returned to its recovery recipient" : "no token is outstanding: closing returns the Bin to its recovery recipient",
      };
    }
    return { open: true, originalCampaignAmount: original, tokensRequiredNow: outstanding };
  }

  /**
   * §4.6. Burns every outstanding token, but never more than `maxTokensToBurn`: pass the "tokens
   * required now" the redeemer approved (`redemptionQuote`). `recipient` must be a wallet.
   */
  async redeemIx(redeemer: PublicKey, recipient: PublicKey, maxTokensToBurn: bigint): Promise<TransactionInstruction> {
    await this.requireWallet(recipient, "the recipient");
    return (await this.methods())
      .redeemBin(new BN(maxTokensToBurn.toString()))
      .accountsStrict({
        redeemer,
        recipient,
        config: this.at.config,
        bin: this.at.bin,
        campaign: this.at.campaign,
        rewardMint: this.mint,
        reserve: this.at.reserve(this.mint),
        redeemerToken: getAssociatedTokenAddressSync(this.mint, redeemer),
        binAsset: this.binAsset,
        redemption: this.at.redemption,
        mplCoreProgram: MPL_CORE_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        binCollection: await this.binCollection(),
      })
      .instruction();
  }

  /** Redeems with `maxTokensToBurn`, by default the current quote (refused unless redemption is open). */
  async redeem(redeemer: Actor, recipient: PublicKey, maxTokensToBurn?: bigint, progress?: SendProgress): Promise<string> {
    if (maxTokensToBurn === undefined) {
      const quote = await this.redemptionQuote();
      if (!quote.open || quote.tokensRequiredNow === null) throw new Error(`no redemption now: ${quote.reason}`);
      maxTokensToBurn = quote.tokensRequiredNow;
    }
    return this.send([await this.redeemIx(redeemer.publicKey, recipient, maxTokensToBurn)], [redeemer], progress);
  }

  /** §4.9: after the close, with no token outstanding, anyone sends the Bin to its recovery recipient. */
  async returnUnclaimedIx(caller: PublicKey, recovery: PublicKey): Promise<TransactionInstruction> {
    return (await this.methods())
      .returnUnclaimedBin()
      .accountsStrict({
        caller,
        config: this.at.config,
        bin: this.at.bin,
        campaign: this.at.campaign,
        rewardMint: this.mint,
        reserve: this.at.reserve(this.mint),
        binAsset: this.binAsset,
        recovery,
        mplCoreProgram: MPL_CORE_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        binCollection: await this.binCollection(),
      })
      .instruction();
  }

  async returnUnclaimed(caller: Actor, recovery: PublicKey, progress?: SendProgress): Promise<string> {
    return this.send([await this.returnUnclaimedIx(caller.publicKey, recovery)], [caller], progress);
  }

  async setPauseIx(admin: PublicKey, paused: boolean): Promise<TransactionInstruction> {
    return (await this.methods()).setPause(paused).accountsStrict({ admin, config: this.at.config }).instruction();
  }

  async setPause(admin: Keypair, paused: boolean): Promise<string> {
    return this.send([await this.setPauseIx(admin.publicKey, paused)], [admin]);
  }

  async config() {
    return (await this.accounts()).config.fetch(this.at.config);
  }

  async bin() {
    return (await this.accounts()).bin.fetch(this.at.bin);
  }

  async campaign() {
    return (await this.accounts()).campaign.fetch(this.at.campaign);
  }

  async retirementReceipt(source: PublicKey) {
    return (await this.accounts()).retirementReceipt.fetch(this.at.receipt(source));
  }

  /** The redemption receipt, or null if the Bin was not redeemed. */
  async redemptionReceipt() {
    return (await this.accounts()).redemptionReceipt.fetchNullable(this.at.redemption);
  }

  /**
   * Every intake receipt of this Bin, in order, and whether they reproduce the Bin's history head
   * (§6): `head = sha256("bitkoko-bins-v1" || prior head || receipt address || sha256(receipt))`.
   * `verified` is false if a receipt is missing, changed or out of order.
   */
  async history(): Promise<{ receipts: { address: PublicKey; receipt: RetirementReceiptAccount }[]; verified: boolean }> {
    const bin = await this.bin();
    const found = await this.connection.getProgramAccounts(this.program.programId, {
      commitment: "confirmed",
      filters: [{ memcmp: this.program.coder.accounts.memcmp("retirementReceipt") }, { memcmp: { offset: 8, bytes: this.at.bin.toBase58() } }],
    });
    const receipts = found
      .map(({ pubkey, account }) => ({
        address: pubkey,
        data: account.data,
        receipt: this.program.coder.accounts.decode<RetirementReceiptAccount>("retirementReceipt", account.data),
      }))
      .sort((a, b) => a.receipt.sequence.cmp(b.receipt.sequence));
    let head: Uint8Array = new Uint8Array(32);
    let inOrder = true;
    for (const [index, { address, data, receipt }] of receipts.entries()) {
      if (!receipt.sequence.eqn(index + 1) || !Buffer.from(receipt.priorHead).equals(Buffer.from(head))) inOrder = false;
      // The receipt's Borsh encoding is the account data after Anchor's 8-byte discriminator.
      const receiptHash = await sha256Bytes(data.subarray(8));
      head = await sha256Bytes(Buffer.concat([HISTORY_DOMAIN, head, address.toBuffer(), receiptHash]));
    }
    const verified = inOrder && bin.receiptCount.eqn(receipts.length) && Buffer.from(bin.historyHead).equals(Buffer.from(head));
    return { receipts: receipts.map(({ address, receipt }) => ({ address, receipt })), verified };
  }

  /**
   * The permits of this Bin's campaign that name `owner`, or every owner's when `owner` is null:
   * for each source (or token mint, and owner) the highest revision, with its status. An unused,
   * unrevoked one is the latest of its chain (§5). Shows a wallet what it may retire without
   * listing everything it holds; the admin sees all of them.
   */
  async permitsFor(owner: PublicKey | null): Promise<{
    assets: { address: PublicKey; permit: PermitAccount; status: PermitStatus }[];
    tokens: { address: PublicKey; permit: TokenPermitAccount; status: PermitStatus }[];
  }> {
    const accounts = await this.accounts();
    // Both layouts: discriminator, campaign, source or mint, owner.
    const filters = [
      { memcmp: { offset: 8, bytes: this.at.campaign.toBase58() } },
      ...(owner ? [{ memcmp: { offset: 72, bytes: owner.toBase58() } }] : []),
    ];
    const [permits, tokenPermits] = await Promise.all([accounts.permit.all(filters), accounts.tokenPermit.all(filters)]);
    const latest = <T extends { revision: number; used: boolean; revoked: boolean }>(all: { publicKey: PublicKey; account: T }[], chain: (permit: T) => string) => {
      const byChain = new Map<string, { publicKey: PublicKey; account: T }>();
      for (const entry of all) {
        const kept = byChain.get(chain(entry.account));
        if (!kept || entry.account.revision > kept.account.revision) byChain.set(chain(entry.account), entry);
      }
      return [...byChain.values()].map(({ publicKey, account }) => ({
        address: publicKey,
        permit: account,
        status: (account.used ? "used" : account.revoked ? "revoked" : "valid") as PermitStatus,
      }));
    };
    return {
      assets: latest(permits, (permit: PermitAccount) => permit.sourceAsset.toBase58()),
      // A token permit's chain is one owner and mint (§4.8), so another owner's is a chain of its own.
      tokens: latest(tokenPermits, (permit: TokenPermitAccount) => `${permit.mint.toBase58()}:${permit.owner.toBase58()}`),
    };
  }

  /**
   * Simulates `ixs` as one transaction paid by `payer`, without a signature: whether the program
   * would accept it now, the fee, and the payer's other SOL change (rent, refunds). Show it before
   * asking a wallet to sign (§6). A simulation is an estimate; the chain decides.
   */
  async preview(ixs: TransactionInstruction[], payer: PublicKey): Promise<Preview> {
    await this.ready();
    const { blockhash } = await this.connection.getLatestBlockhash("confirmed");
    const message = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToLegacyMessage();
    const [before, feeResponse, simulation] = await Promise.all([
      this.connection.getBalance(payer, "confirmed"),
      this.connection.getFeeForMessage(message, "confirmed"),
      this.connection.simulateTransaction(new VersionedTransaction(message), {
        sigVerify: false,
        commitment: "confirmed",
        accounts: { encoding: "base64", addresses: [payer.toBase58()] },
      }),
    ]);
    const fee = feeResponse.value ?? 5_000;
    const { err, logs, accounts: after } = simulation.value;
    if (err) return { ok: false, error: programError(logs ?? []) ?? JSON.stringify(err), fee, otherChange: 0 };
    // The simulated balance already has the fee taken off.
    const otherChange = after?.[0] ? after[0].lamports - before + fee : 0;
    return { ok: true, fee, otherChange };
  }
}
