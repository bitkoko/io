// The Gateway program's client (protocol/gateway/program; docs/GATEWAY-SPEC.md §5, §6): its account addresses,
// the route authorization text a creator signs with their Ethereum key, the attesters' ed25519 instruction, and
// the claim. The program rebuilds the same text and the same digests on chain, so any difference here makes the
// program refuse, never accept something else.
import { AnchorProvider, BN, Program } from "@coral-xyz/anchor";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, TransactionInstruction, type Connection } from "@solana/web3.js";
import { bytesToHex, getAddress, hexToBytes, numberToBytes, type Address } from "viem";
import idlJson from "../../protocol/gateway/program/idl/bitkoko_gateway.json";
import type { BitkokoGateway } from "../../protocol/gateway/program/idl/bitkoko_gateway";
import type { StatementSignature } from "./attester";
import { balanceStatementDigest, type BalanceStatement } from "./gateway-encoding";

const IDL = idlJson as unknown as BitkokoGateway;
export const GATEWAY_PROGRAM_ID = new PublicKey(IDL.address);
export const CORE_PROGRAM_ID = new PublicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
const ED25519_PROGRAM_ID = new PublicKey("Ed25519SigVerify111111111111111111111111111");
const SEED = new TextEncoder().encode("bkgw-v1");
const text = (s: string) => new TextEncoder().encode(s);
const u32le = (n: number) => numberToBytes(n, { size: 4 }).reverse();
const u64le = (n: bigint) => numberToBytes(n, { size: 8 }).reverse();
const u64be = (n: bigint) => numberToBytes(n, { size: 8 });
const pda = (seeds: Uint8Array[], program: PublicKey) => PublicKey.findProgramAddressSync(seeds, program)[0];

/** Every account the program keeps, at its seeds (§5). */
export const gatewayAddresses = (program = GATEWAY_PROGRAM_ID) => ({
  config: pda([SEED, text("config")], program),
  /** The attester set the admin proposed, while it waits to take effect (§9). */
  attesterChange: pda([SEED, text("attester-change")], program),
  source: (chainId: bigint, contract: Address) => pda([SEED, text("source"), u64be(chainId), hexToBytes(contract)], program),
  route: (collection: PublicKey) => pda([SEED, text("route"), collection.toBytes()], program),
  metadataSet: (route: PublicKey, index: number) => pda([SEED, text("metadata-set"), route.toBytes(), u32le(index)], program),
  ledger: (retirementAddress: Address) => pda([SEED, text("ledger"), hexToBytes(retirementAddress)], program),
  /** A recorded balance statement, at its digest and the attester epoch it was recorded under (§4). */
  statement: (digest: Uint8Array, epoch: number) => pda([SEED, text("statement"), digest, u32le(epoch)], program),
  /** A successor's address is fixed by its retirement address and copy number (1-based), so anyone can find it. */
  successor: (retirementAddress: Address, copy: bigint) => pda([SEED, text("successor"), hexToBytes(retirementAddress), u64le(copy)], program),
});

/** GATEWAY-SPEC §8: sha256("bitkoko/sealed-authority/v1") read as a public key. Off the curve: nobody can sign as it. */
export const SEALED_AUTHORITY_KEY = new PublicKey("6aGDizjvzL3tU286NaHCpBxfoDUzTgmB4mt8mRycRFdr");

/** The attester epoch now: a statement is recorded, and claimed on, under the current one. */
export async function attesterEpoch(program: Program<BitkokoGateway>): Promise<number> {
  return (await program.account.config.fetch(gatewayAddresses(program.programId).config)).attesterEpoch;
}

export interface AttesterChangeNotice {
  attesters: PublicKey[];
  threshold: number;
  /** Unix seconds on Solana's clock: the earliest it can take effect. */
  effectiveAt: number;
}

/** The proposed attester set, or null. Null too when the attesters changed since: the program refuses to apply it then. */
export async function pendingAttesterChange(program: Program<BitkokoGateway>): Promise<AttesterChangeNotice | null> {
  const at = gatewayAddresses(program.programId);
  const [change, config] = await Promise.all([program.account.attesterChange.fetchNullable(at.attesterChange), program.account.config.fetch(at.config)]);
  if (!change || change.attesterEpoch !== config.attesterEpoch) return null;
  return { attesters: change.attesters.map((a) => new PublicKey(Uint8Array.from(a))), threshold: change.threshold, effectiveAt: change.effectiveAt.toNumber() };
}

/** Anchor needs a wallet to build instructions; nothing is ever signed with this one. */
export function gatewayProgram(connection: Connection): Program<BitkokoGateway> {
  const noWallet = {
    publicKey: Keypair.generate().publicKey,
    signTransaction: async <T>(transaction: T) => transaction,
    signAllTransactions: async <T>(transactions: T[]) => transactions,
  };
  return new Program<BitkokoGateway>(IDL, new AnchorProvider(connection, noWallet as ConstructorParameters<typeof AnchorProvider>[1], {}));
}

export interface RouteAuthorization {
  chainId: bigint;
  contract: Address;
  creator: Address;
  genesisHash: Uint8Array;
  gateway: PublicKey;
  collection: PublicKey;
  /** The creator's Solana wallet, which signs the registration and alone can close the route (§8). */
  collectionAuthority: PublicKey;
  collectionName: string;
  collectionUri: string;
  collectionMetadataSha256: Uint8Array;
  royalties: { basisPoints: number; wallet: PublicKey } | null;
  route: PublicKey;
  metadataAuthority: PublicKey;
  nonce: bigint;
}

const LINE_BREAKS = ["\n", "\r", "\u000b", "\u000c", "\u0085", "\u2028", "\u2029"];
const hasLineBreak = (text: string) => LINE_BREAKS.some((c) => text.includes(c));

/** §6: the exact text the creator signs with `personal_sign`. The program refuses a name or URI with a line break. */
export function routeAuthorizationMessage(a: RouteAuthorization): string {
  if (hasLineBreak(a.collectionName) || hasLineBreak(a.collectionUri)) throw new Error("The collection's name and URI cannot contain a line break.");
  if (a.genesisHash.length !== 32 || a.collectionMetadataSha256.length !== 32) throw new Error("The genesis hash and the metadata sha256 are 32 bytes.");
  return [
    "Bitkoko Gateway route authorization v2",
    `Source chain: ${a.chainId}`,
    `Contract: ${getAddress(a.contract)}`,
    `Creator: ${getAddress(a.creator)}`,
    `Solana cluster: ${new PublicKey(a.genesisHash).toBase58()}`,
    `Gateway: ${a.gateway.toBase58()}`,
    `Collection: ${a.collection.toBase58()}`,
    `Creator's Solana wallet: ${a.collectionAuthority.toBase58()}`,
    `Collection name: ${a.collectionName}`,
    `Collection metadata: ${a.collectionUri}`,
    `Collection metadata sha256: ${bytesToHex(a.collectionMetadataSha256).slice(2)}`,
    `Royalties: ${a.royalties ? `${a.royalties.basisPoints} to ${a.royalties.wallet.toBase58()}` : "none"}`,
    `Collection update authority, until sealed: ${a.route.toBase58()}`,
    `Metadata authority: ${a.metadataAuthority.toBase58()}`,
    `Nonce: ${a.nonce}`,
  ].join("\n");
}

/**
 * One ed25519 precompile instruction carrying every attester's signature over one 32-byte digest. Every offset
 * points inside this instruction (index 0xffff), which is the only kind the Gateway counts (§4).
 */
export function attesterSignaturesInstruction(digest: Uint8Array, signatures: StatementSignature[]): TransactionInstruction {
  if (digest.length !== 32) throw new Error("A statement digest is 32 bytes.");
  if (signatures.length === 0 || signatures.length > 255) throw new Error("1 to 255 signatures.");
  const header = 2 + signatures.length * 14;
  const messageOffset = header + signatures.length * 96;
  const data = new Uint8Array(messageOffset + 32);
  const view = new DataView(data.buffer);
  data[0] = signatures.length;
  signatures.forEach(({ publicKey, signature }, i) => {
    const keyOffset = header + i * 96;
    [keyOffset + 32, 0xffff, keyOffset, 0xffff, messageOffset, 32, 0xffff].forEach((v, j) => view.setUint16(2 + i * 14 + j * 2, v, true));
    data.set(publicKey, keyOffset);
    data.set(signature, keyOffset + 32);
  });
  data.set(digest, messageOffset);
  return new TransactionInstruction({ programId: ED25519_PROGRAM_ID, keys: [], data: Buffer.from(data) });
}

const bytes = (u: Uint8Array) => Array.from(u);
const u256be = (n: bigint) => numberToBytes(n, { size: 32 });

/**
 * Records a statement the attesters signed (§4): their ed25519 signatures and `record_statement`, in one
 * transaction. `signedDigest` is what the signatures instruction says was signed; default the statement's own
 * digest (tests override it to show an edited statement is refused).
 */
export async function recordStatementInstructions(
  program: Program<BitkokoGateway>,
  payer: PublicKey,
  s: BalanceStatement,
  signatures: StatementSignature[],
  signedDigest?: Uint8Array,
  epoch?: number,
): Promise<TransactionInstruction[]> {
  const digest = hexToBytes(balanceStatementDigest(s));
  const recordedUnder = epoch ?? (await attesterEpoch(program));
  const record = await program.methods
    .recordStatement({
      chainId: new BN(s.chainId.toString()),
      contract: bytes(hexToBytes(s.contract)),
      standard: s.standard === "ERC-721" ? 1 : 2,
      tokenId: bytes(u256be(s.tokenId)),
      holder: bytes(hexToBytes(s.holder)),
      quantity: new BN(s.quantity.toString()),
      blockNumber: new BN(s.blockNumber.toString()),
      blockHash: bytes(hexToBytes(s.blockHash)),
      blockTimestamp: new BN(s.blockTimestamp.toString()),
      nextBlockTimestamp: new BN(s.nextBlockTimestamp.toString()),
      digest: bytes(digest),
    })
    .accountsStrict({
      payer,
      config: gatewayAddresses(program.programId).config,
      statement: gatewayAddresses(program.programId).statement(digest, recordedUnder),
      instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
  return [attesterSignaturesInstruction(signedDigest ?? digest, signatures), record];
}

/** A claim needs a statement about a block at most this old by Solana's clock (the program's `MAX_STATEMENT_AGE`, §5). */
export const MAX_STATEMENT_AGE_SECONDS = 6 * 60 * 60;

export interface ClaimInput {
  payer: PublicKey;
  route: PublicKey;
  collection: PublicKey;
  recipient: PublicKey;
  /** The recorded statement this claim relies on. */
  statement: BalanceStatement;
  /** Copies already claimed for this retirement address (the ledger's `claimed`), and how many to mint now. */
  alreadyClaimed: bigint;
  count: number;
  metadata: { name: string; uri: string; contentSha256: Uint8Array };
  setIndex: number;
  proof: Uint8Array[];
  /** The attester epoch the statement was recorded under; default the current one, the only one a claim accepts. */
  epoch?: number;
}

/** The claim's instructions (§5): a compute budget and `claim_migration`, against a recorded statement. */
export async function claimInstructions(program: Program<BitkokoGateway>, input: ClaimInput): Promise<TransactionInstruction[]> {
  const at = gatewayAddresses(program.programId);
  const s = input.statement;
  const successors = Array.from({ length: input.count }, (_, i) => at.successor(s.holder, input.alreadyClaimed + BigInt(i + 1)));
  const claim = await program.methods
    .claimMigration({
      count: input.count,
      name: input.metadata.name,
      uri: input.metadata.uri,
      contentSha256: bytes(input.metadata.contentSha256),
      setIndex: input.setIndex,
      proof: input.proof.map(bytes),
    })
    .accountsStrict({
      payer: input.payer,
      config: at.config,
      route: input.route,
      metadataSet: at.metadataSet(input.route, input.setIndex),
      statement: at.statement(hexToBytes(balanceStatementDigest(s)), input.epoch ?? (await attesterEpoch(program))),
      ledger: at.ledger(s.holder),
      recipient: input.recipient,
      collection: input.collection,
      coreProgram: CORE_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .remainingAccounts(successors.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })))
    .instruction();
  return [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), claim];
}

/** §8: the creator's Solana wallet closes the route to new retirements. Claims stay open for the claim window. */
export async function closeRouteInstruction(program: Program<BitkokoGateway>, input: { collectionAuthority: PublicKey; route: PublicKey }): Promise<TransactionInstruction> {
  return program.methods
    .closeRoute()
    .accountsStrict({ collectionAuthority: input.collectionAuthority, config: gatewayAddresses(program.programId).config, route: input.route })
    .instruction();
}

/** §8: after a closed route's claim window, anyone can hand its collection to the sealed key. */
export async function sealRouteInstruction(program: Program<BitkokoGateway>, input: { payer: PublicKey; route: PublicKey; collection: PublicKey }): Promise<TransactionInstruction> {
  return program.methods
    .sealRoute()
    .accountsStrict({
      payer: input.payer,
      config: gatewayAddresses(program.programId).config,
      route: input.route,
      collection: input.collection,
      sealedAuthority: SEALED_AUTHORITY_KEY,
      coreProgram: CORE_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
}

export interface ReserveInput {
  payer: PublicKey;
  route: PublicKey;
  recipient: PublicKey;
  /** The retirement address this route, recipient and token derive; the program recomputes it. */
  retirementAddress: Address;
  tokenId: bigint;
  metadata: { name: string; uri: string; contentSha256: Uint8Array };
  setIndex: number;
  proof: Uint8Array[];
}

/** §5: registers a migration before its original is retired; the program checks its metadata against the claim's limits. */
export async function reserveInstruction(program: Program<BitkokoGateway>, input: ReserveInput): Promise<TransactionInstruction> {
  const at = gatewayAddresses(program.programId);
  return program.methods
    .reserveMigration({
      retirementAddress: bytes(hexToBytes(input.retirementAddress)),
      tokenId: bytes(u256be(input.tokenId)),
      setIndex: input.setIndex,
      name: input.metadata.name,
      uri: input.metadata.uri,
      contentSha256: bytes(input.metadata.contentSha256),
      proof: input.proof.map(bytes),
    })
    .accountsStrict({
      payer: input.payer,
      config: at.config,
      route: input.route,
      metadataSet: at.metadataSet(input.route, input.setIndex),
      recipient: input.recipient,
      ledger: at.ledger(input.retirementAddress),
      systemProgram: SystemProgram.programId,
    })
    .instruction();
}

/** §8: settles a registered migration on a closed route against a statement recorded about a block after its window. */
export async function settleInstruction(program: Program<BitkokoGateway>, input: { route: PublicKey; retirementAddress: Address; statement: BalanceStatement; epoch?: number }): Promise<TransactionInstruction> {
  const at = gatewayAddresses(program.programId);
  return program.methods
    .settleMigration()
    .accountsStrict({
      config: at.config,
      route: input.route,
      ledger: at.ledger(input.retirementAddress),
      statement: at.statement(hexToBytes(balanceStatementDigest(input.statement)), input.epoch ?? (await attesterEpoch(program))),
    })
    .instruction();
}

