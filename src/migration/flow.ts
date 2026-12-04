// One token's migration from Ethereum to Solana, as the app runs it (docs/GATEWAY-SPEC.md):
//   1. find what the holder's Ethereum wallet holds on a route;
//   2. retire it: send it to its retirement address, computed from the route, the token and the Solana recipient;
//   3. wait for Ethereum to finalize that block;
//   4. collect the attesters' signed statement about it;
//   5. record the statement and claim the successor on Solana.
// Every fact is read from the chains, never from the request or the page. Browser-safe; the network comes in `deps`.
import { PublicKey, SYSVAR_CLOCK_PUBKEY, type Connection, type TransactionInstruction } from "@solana/web3.js";
import { bytesToBigInt, bytesToHex, encodeFunctionData, getAddress, hexToBytes, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { collectStatement, type CollectOptions, type CollectResult, type GatewayExpectation } from "./attester-api";
import type { StatementSignature } from "./attester";
import { copiesPerClaim } from "./claim-limits";
import { approvedPiece, sourceOf, type DeploymentPiece, type DeploymentRoute, type MigrationDeployment } from "./deployment";
import { balanceStatementDigest, retirementAddressV2, type BalanceStatement } from "./gateway-encoding";
import { routerData } from "./retirement-router";
import { mintedBalance } from "./storefront-mint";
import { attesterEpoch, claimInstructions, gatewayAddresses, gatewayProgram, MAX_STATEMENT_AGE_SECONDS, recordStatementInstructions, settleInstruction } from "./gateway-program";

export type EthReader = Pick<PublicClient, "readContract" | "getBlock" | "getCode">;

export interface FlowDeps {
  deployment: MigrationDeployment;
  eth: EthReader;
  connection: Connection;
}

const ERC721_ABI = parseAbi([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)",
  "function mint(address to, uint256 tokenId)",
]);
const ERC1155_ABI = parseAbi([
  "function balanceOf(address account, uint256 id) view returns (uint256)",
  "function safeTransferFrom(address from, address to, uint256 id, uint256 value, bytes data)",
  "function mint(address to, uint256 id, uint256 amount)",
]);

/** The deployment's Gateway must be the program this app was built against. */
function program(deps: FlowDeps) {
  const p = gatewayProgram(deps.connection);
  if (p.programId.toBase58() !== deps.deployment.gateway.programId) {
    throw new Error(`This app is built for the Gateway ${p.programId.toBase58()}, and the deployment names ${deps.deployment.gateway.programId}.`);
  }
  return p;
}

export interface Holding {
  route: DeploymentRoute;
  tokenId: bigint;
  /** What the wallet holds now: 1 for an ERC-721. */
  quantity: bigint;
  piece: DeploymentPiece;
}

/**
 * The tokens `owner` holds that a route can migrate: those whose successor metadata the creator approved, including a
 * creator's unminted Storefront copies. Plain reads, no Multicall contract (a local chain has none): one call per token,
 * which a client with JSON-RPC batching sends as one request.
 */
export async function migratableHoldings(deps: FlowDeps, owner: Address): Promise<Holding[]> {
  const found: Holding[] = [];
  for (const route of deps.deployment.routes) {
    const pieces = route.sets.flatMap((s) => s.pieces);
    if (pieces.length === 0) continue;
    const ids = pieces.map((p) => BigInt(p.tokenId));
    if (route.standard === "ERC-721") {
      const owners = await Promise.all(
        ids.map((id) => deps.eth.readContract({ address: route.contract, abi: ERC721_ABI, functionName: "ownerOf", args: [id] }).catch(() => null)),
      );
      owners.forEach((o, i) => {
        if (o && getAddress(o) === getAddress(owner)) found.push({ route, tokenId: ids[i], quantity: 1n, piece: pieces[i] });
      });
    } else {
      // balanceOf, not balanceOfBatch: on the Shared Storefront only balanceOf counts a creator's unminted copies, which
      // they can mint and retire.
      const balances = await Promise.all(ids.map((id) => deps.eth.readContract({ address: route.contract, abi: ERC1155_ABI, functionName: "balanceOf", args: [owner, id] }).catch(() => 0n)));
      balances.forEach((b, i) => {
        if (b > 0n) found.push({ route, tokenId: ids[i], quantity: b, piece: pieces[i] });
      });
    }
  }
  return found;
}

const destination = (d: MigrationDeployment) => ({ genesisHash: new PublicKey(d.solana.genesisHash).toBytes(), gatewayProgram: new PublicKey(d.gateway.programId).toBytes() });

/** §3: where `tokenId` is sent to migrate it on `route` for `recipient`. Nobody holds a key for it. */
export const retirementAddressFor = (d: MigrationDeployment, route: DeploymentRoute, recipient: PublicKey, tokenId: bigint): Address =>
  retirementAddressV2(destination(d), { kind: "migrate", target: new PublicKey(route.route).toBytes() }, recipient.toBytes(), sourceOf(d, route, tokenId));

/** An Ethereum transaction as the app asks a wallet to send it. */
export interface EvmTransactionRequest {
  chainId: bigint;
  from: Address;
  to: Address;
  data: Hex;
  value: bigint;
}

/**
 * The retirement: `from` sends `quantity` of the token to the retirement router (GATEWAY-SPEC §3) with the standard's
 * safe transfer, naming its retirement address and a deadline `retireDeadlineSeconds` after `ethereumNow`. The router
 * forwards it in the same transaction, or, if it reaches the chain after the deadline, reverts it: the token stays put.
 * `ethereumNow` is the source chain's latest block time, never this computer's clock, which can be set to anything
 * (`retirementDeadline` in retire-check.ts checks the result against the settlement boundary).
 */
export function retireTransaction(
  d: MigrationDeployment,
  route: DeploymentRoute,
  from: Address,
  recipient: PublicKey,
  tokenId: bigint,
  quantity: bigint,
  ethereumNow: bigint,
): EvmTransactionRequest & { deadline: bigint } {
  const retirement = retirementAddressFor(d, route, recipient, tokenId);
  const deadline = ethereumNow + BigInt(d.ethereum.retireDeadlineSeconds);
  const forward = routerData(retirement, deadline);
  const router = d.ethereum.retirementRouter;
  const data =
    route.standard === "ERC-721"
      ? encodeFunctionData({ abi: ERC721_ABI, functionName: "safeTransferFrom", args: [from, router, tokenId, forward] })
      : encodeFunctionData({ abi: ERC1155_ABI, functionName: "safeTransferFrom", args: [from, router, tokenId, quantity, forward] });
  return { chainId: BigInt(d.ethereum.chainId), from: getAddress(from), to: route.contract, data, value: 0n, deadline };
}

/** A test mint, for test contracts anyone may mint from. Test networks only. */
export function testMintTransaction(d: MigrationDeployment, contract: Address, to: Address, tokenId: bigint, quantity = 1n): EvmTransactionRequest {
  const entry = d.testMint.find((m) => getAddress(m.contract) === getAddress(contract));
  if (!entry) throw new Error("That contract is not a test contract of this deployment.");
  const data =
    entry.standard === "ERC-721"
      ? encodeFunctionData({ abi: ERC721_ABI, functionName: "mint", args: [to, tokenId] })
      : encodeFunctionData({ abi: ERC1155_ABI, functionName: "mint", args: [to, tokenId, quantity] });
  return { chainId: BigInt(d.ethereum.chainId), from: getAddress(to), to: entry.contract, data, value: 0n };
}

export type MigrationStage = "not retired" | "waiting for finality" | "ready to claim" | "claimed";

export interface MigrationStatus {
  retirementAddress: Address;
  /** Held by the retirement address at the latest block, and at the finalized block. */
  heldNow: bigint;
  heldFinal: bigint;
  finalizedBlock: bigint;
  /** Successors already claimed against the retirement address, and their addresses. */
  claimed: bigint;
  successors: string[];
  stage: MigrationStage;
  /** Registered on Solana (`reserve_migration`), which a retirement needs first: only a registered one can be claimed. */
  registered: boolean;
  /** Settled: nothing more will be claimed for it (§8). */
  settled: boolean;
}

/** How much of the token an address holds, as the attesters count it: minted copies only (`mintedBalance`). */
export async function heldAt(deps: FlowDeps, route: DeploymentRoute, holder: Address, tokenId: bigint, blockNumber?: bigint): Promise<bigint> {
  if (route.standard === "ERC-721") {
    try {
      const owner = await deps.eth.readContract({ address: route.contract, abi: ERC721_ABI, functionName: "ownerOf", args: [tokenId], blockNumber });
      return getAddress(owner) === getAddress(holder) ? 1n : 0n;
    } catch {
      return 0n; // not minted yet, or burned
    }
  }
  try {
    return await mintedBalance(deps.eth, route.contract, holder, tokenId, blockNumber);
  } catch (e) {
    // At a block before the contract existed there is no code to answer: nothing was held there. Any other failure is real.
    if ((e as { shortMessage?: string }).shortMessage?.includes("returned no data")) return 0n;
    throw e;
  }
}

/** Where one token's migration stands, read from both chains. */
export async function migrationStatus(deps: FlowDeps, route: DeploymentRoute, recipient: PublicKey, tokenId: bigint): Promise<MigrationStatus> {
  const retirementAddress = retirementAddressFor(deps.deployment, route, recipient, tokenId);
  const p = program(deps);
  const at = gatewayAddresses(p.programId);
  const finalized = await deps.eth.getBlock({ blockTag: "finalized" });
  const [heldNow, heldFinal, ledger] = await Promise.all([
    heldAt(deps, route, retirementAddress, tokenId),
    heldAt(deps, route, retirementAddress, tokenId, finalized.number),
    p.account.migrationLedger.fetchNullable(at.ledger(retirementAddress)),
  ]);
  const claimed = BigInt(ledger?.claimed.toString() ?? 0);
  const successors = Array.from({ length: Number(claimed) }, (_, i) => at.successor(retirementAddress, BigInt(i + 1)).toBase58());
  const stage: MigrationStage =
    heldNow === 0n && heldFinal === 0n && claimed === 0n
      ? "not retired"
      : heldFinal > claimed
        ? "ready to claim"
        : heldNow > claimed
          ? "waiting for finality"
          : "claimed";
  return { retirementAddress, heldNow, heldFinal, finalizedBlock: finalized.number, claimed, successors, stage, registered: ledger !== null, settled: ledger?.settled ?? false };
}

/** What the attesters' client checks each answer against: the Gateway's own configuration, read from the chain. */
export async function gatewayExpectation(deps: FlowDeps): Promise<GatewayExpectation> {
  const p = program(deps);
  const config = await p.account.config.fetch(gatewayAddresses(p.programId).config);
  const genesis = new PublicKey(Uint8Array.from(config.genesisHash));
  if (genesis.toBase58() !== deps.deployment.solana.genesisHash) throw new Error("The Gateway was set up for another Solana cluster than this deployment's.");
  const actual = await deps.connection.getGenesisHash();
  if (actual !== genesis.toBase58()) throw new Error("The app's Solana connection is on another cluster than this deployment's.");
  return {
    programId: p.programId,
    genesisHash: genesis.toBytes(),
    chainId: BigInt(deps.deployment.ethereum.chainId),
    attesters: config.attesters.map((a) => Uint8Array.from(a)),
    threshold: config.threshold,
  };
}

/** Step 4: asks every attester about the retirement, and returns a statement a threshold of them signed. */
export async function collectForClaim(deps: FlowDeps, route: DeploymentRoute, recipient: PublicKey, tokenId: bigint, options?: CollectOptions): Promise<CollectResult> {
  return collectStatement(
    deps.deployment.attesterUrls,
    await gatewayExpectation(deps),
    { route: new PublicKey(route.route), recipient, source: sourceOf(deps.deployment, route, tokenId) },
    options,
  );
}

/** A registered migration on a route that is not settled yet: it holds the route open (GATEWAY-SPEC §8). */
export interface PendingMigration {
  retirementAddress: Address;
  recipient: PublicKey;
  tokenId: bigint;
  claimed: bigint;
}

/** The route's registered migrations not settled yet, from the Gateway's ledgers (an account scan: a keyed RPC on mainnet). */
export async function pendingMigrations(deps: FlowDeps, route: DeploymentRoute): Promise<PendingMigration[]> {
  const p = program(deps);
  // A ledger's route sits after its 8-byte discriminator and 20-byte retirement address.
  const ledgers = await p.account.migrationLedger.all([{ memcmp: { offset: 8 + 20, bytes: route.route } }]);
  return ledgers
    .filter((l) => !l.account.settled)
    .map((l) => ({
      retirementAddress: getAddress(bytesToHex(Uint8Array.from(l.account.retirementAddress))),
      recipient: l.account.recipient,
      tokenId: bytesToBigInt(Uint8Array.from(l.account.tokenId)),
      claimed: BigInt(l.account.claimed.toString()),
    }));
}

/** A statement for settling a registered migration: one saying nothing arrived is wanted here, not refused. */
export async function collectForSettlement(deps: FlowDeps, route: DeploymentRoute, pending: PendingMigration, options?: CollectOptions): Promise<CollectResult> {
  return collectStatement(
    deps.deployment.attesterUrls,
    await gatewayExpectation(deps),
    { route: new PublicKey(route.route), recipient: pending.recipient, source: sourceOf(deps.deployment, route, pending.tokenId), settle: true },
    options,
  );
}

/** Records the settling statement (when not recorded under the current attesters) and settles the migration. */
export async function settleTransactions(
  deps: FlowDeps,
  o: { route: DeploymentRoute; retirementAddress: Address; payer: PublicKey; statement: BalanceStatement; signatures: StatementSignature[] },
): Promise<{ record: TransactionInstruction[] | null; settle: TransactionInstruction[] }> {
  const p = program(deps);
  const at = gatewayAddresses(p.programId);
  if (getAddress(o.statement.holder) !== getAddress(o.retirementAddress)) throw new Error("The statement is not about this migration's retirement address.");
  await requireStatementTime(deps, o.statement, false);
  const epoch = await attesterEpoch(p);
  const recorded = (await deps.connection.getAccountInfo(at.statement(hexToBytes(balanceStatementDigest(o.statement)), epoch))) !== null;
  const record = recorded ? null : await recordStatementInstructions(p, o.payer, o.statement, o.signatures, undefined, epoch);
  const settle = await settleInstruction(p, { route: new PublicKey(o.route.route), retirementAddress: o.retirementAddress, statement: o.statement, epoch });
  return { record, settle: [settle] };
}

/** Solana's clock as a program reads it: the clock sysvar's time, after its slot, epoch start, epoch and schedule epoch. */
export async function solanaClock(connection: Connection): Promise<number> {
  const account = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed");
  if (!account) throw new Error("Solana did not give its clock.");
  return Number(new DataView(account.data.buffer, account.data.byteOffset, account.data.length).getBigInt64(32, true));
}

/**
 * Why the Gateway would refuse a statement for its time, or null (GATEWAY-SPEC §5, §8). Checked before the wallet is
 * asked: recording a statement and using it are two transactions, and only the first can be simulated. `forClaim` also
 * holds it to the age a claim accepts, with ten minutes left to sign and send.
 */
export function statementTimeProblem(blockTimestamp: bigint, solanaNow: number, forClaim: boolean): string | null {
  const age = solanaNow - Number(blockTimestamp);
  if (age < 0) return `Solana's clock is ${-age} second${age === -1 ? "" : "s"} behind the block the attesters signed about, and the Gateway waits for it. Try again shortly. Nothing was sent.`;
  if (forClaim && age > MAX_STATEMENT_AGE_SECONDS - 600) {
    return "The attesters' statement is about a block almost six hours old, the oldest the Gateway takes for a claim. Review the claim again for a new one; if it is refused again, the source chain has stopped finalizing blocks and the claim waits until it resumes. Nothing was sent.";
  }
  return null;
}

async function requireStatementTime(deps: FlowDeps, statement: BalanceStatement, forClaim: boolean): Promise<void> {
  const problem = statementTimeProblem(statement.blockTimestamp, await solanaClock(deps.connection), forClaim);
  if (problem) throw new Error(problem);
}

export interface ClaimTransactions {
  /** Records the statement (§4); null when it is recorded already. */
  record: TransactionInstruction[] | null;
  claim: TransactionInstruction[];
  /** Successors this claim mints. */
  count: number;
  successors: string[];
}

/** Step 5: the transactions that record the statement and claim what it covers, paid by `payer`. */
export async function claimTransactions(
  deps: FlowDeps,
  o: { route: DeploymentRoute; recipient: PublicKey; payer: PublicKey; tokenId: bigint; statement: BalanceStatement; signatures: StatementSignature[] },
): Promise<ClaimTransactions> {
  const p = program(deps);
  const at = gatewayAddresses(p.programId);
  const expected = retirementAddressFor(deps.deployment, o.route, o.recipient, o.tokenId);
  if (getAddress(o.statement.holder) !== expected || o.statement.tokenId !== o.tokenId || getAddress(o.statement.contract) !== getAddress(o.route.contract)) {
    throw new Error("The statement is not about this token's retirement address.");
  }
  const piece = approvedPiece(deps.deployment, o.route, o.tokenId);
  if (!piece) throw new Error("The creator has not approved metadata for this token, so its successor cannot be minted yet.");
  await requireStatementTime(deps, o.statement, true);
  const ledger = await p.account.migrationLedger.fetchNullable(at.ledger(expected));
  const claimed = BigInt(ledger?.claimed.toString() ?? 0);
  const remaining = o.statement.quantity - claimed;
  if (remaining <= 0n) throw new Error("Everything this statement covers has been claimed.");
  // As many as fit one transaction; the rest are claimed the same way after.
  const fits = BigInt(copiesPerClaim(piece.piece.name, piece.piece.uri, piece.proof.length));
  const count = remaining > fits ? fits : remaining;
  // Recorded under the current attester set? After a rotation the current set records it again (G5).
  const epoch = await attesterEpoch(p);
  const recorded = (await deps.connection.getAccountInfo(at.statement(hexToBytes(balanceStatementDigest(o.statement)), epoch))) !== null;
  const record = recorded ? null : await recordStatementInstructions(p, o.payer, o.statement, o.signatures, undefined, epoch);
  const claim = await claimInstructions(p, {
    payer: o.payer,
    route: new PublicKey(o.route.route),
    collection: new PublicKey(o.route.collection),
    recipient: o.recipient,
    statement: o.statement,
    alreadyClaimed: claimed,
    count: Number(count),
    metadata: { name: piece.piece.name, uri: piece.piece.uri, contentSha256: piece.contentSha256 },
    setIndex: piece.setIndex,
    proof: piece.proof,
    epoch,
  });
  const successors = Array.from({ length: Number(count) }, (_, i) => at.successor(expected, claimed + BigInt(i + 1)).toBase58());
  return { record, claim, count: Number(count), successors };
}
