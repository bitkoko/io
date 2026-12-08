// Before an Ethereum retirement is offered, and again just before it is signed: everything on Solana that its claim
// will need, read from the chain rather than from the deployment file (Codex review G1). A retirement cannot be
// undone, so a stale or wrong deployment file, a paused or closed route, metadata the Gateway does not hold, more
// copies than the token allows, or too few attesters for this source must refuse here, not at the claim.
//
// `prepareRetirement` runs all of them and returns the transaction to sign; `retirementStillSafe` runs them again just
// before the wallet signs it, on the very bytes it will sign: they are the only two that give out or take in a retirement's
// bytes (Grok's audits of 7deeb9a and b7f35cf). The pieces stay exported for tests (`routerData`, `retirementAddressFor`),
// so bytes assembled from them by hand pass neither check; the Gate sends only bytes `retirementStillSafe` passed.
//
// These checks stop a bad start; they cannot keep a route open until the claim. That is the route's claim window
// (GATEWAY-SPEC §8): once retired while open, a holder can claim until the route is sealed.
import { PublicKey } from "@solana/web3.js";
import { encodeFunctionData, getAddress, parseAbi, type Address } from "viem";
import { readyAttesters } from "./attester-api";
import { claimLimitProblem } from "./claim-limits";
import { isRetirementRouter } from "./retirement-router";
import { approvedPiece, sourceOf, type DeploymentRoute, type MigrationDeployment } from "./deployment";
import { gatewayExpectation, migrationStatus, retirementAddressFor, type EvmTransactionRequest, type FlowDeps } from "./flow";
import { metadataLeafHash, verifyMerkleProof } from "./gateway-encoding";
import { gatewayAddresses, gatewayProgram } from "./gateway-program";
import { routerData } from "./retirement-router";
import { readRouteCollection } from "./route-collection";
import { mintCapacity } from "./storefront-mint";

export interface RetirementBlocker {
  reason: string;
  /** The plan parameter the reason is about. */
  param: "route" | "tokenId" | "quantity" | "attesters";
}

const hex = (u: Uint8Array | number[]) => Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");
const when = (seconds: number) => new Date(seconds * 1000).toUTCString();

type RouteKind = { erc721: object } | { erc1155: { copiesPerToken: { toString(): string } } } | { creatorEncoded1155: object };

/** How many copies of `tokenId` the Gateway will ever mint on this route (GATEWAY-SPEC §5), or why none. */
export function copyLimit(kind: RouteKind, creator: number[] | Uint8Array, tokenId: bigint): { limit: bigint } | { reason: string } {
  if ("erc721" in kind) return { limit: 1n };
  if ("erc1155" in kind) return { limit: BigInt(kind.erc1155.copiesPerToken.toString()) };
  const id = tokenId.toString(16).padStart(64, "0");
  if (id.slice(0, 40) !== hex(creator)) return { reason: `Token ${tokenId} was not made by this route's creator, so the Gateway mints nothing for it.` };
  const supply = BigInt(`0x${id.slice(54)}`);
  return supply >= 1n ? { limit: supply } : { reason: `Token ${tokenId} encodes a maximum supply of 0.` };
}

export interface ChainClocks {
  /** The source chain's latest block time: what the router compares the deadline with. */
  ethereumNow: bigint;
  /** Solana's current block time: what a route's close, and so its settlement cutoff, is counted in. */
  solanaNow: number;
  /** The Gateway's claim window, in seconds. */
  claimWindow: number;
  /** The confirmed slot `solanaNow` is the time of: the route must be read as of it or later. */
  slot: number;
}

/** Both chains' clocks and the claim window, read from the chains, never from this computer's clock. */
export async function chainClocks(flow: FlowDeps): Promise<ChainClocks> {
  const program = gatewayProgram(flow.connection);
  const [head, slot, config] = await Promise.all([
    flow.eth.getBlock({ blockTag: "latest" }),
    flow.connection.getSlot("confirmed"),
    program.account.config.fetch(gatewayAddresses(program.programId).config, "confirmed"),
  ]);
  const solanaNow = await flow.connection.getBlockTime(slot);
  if (solanaNow === null) throw new Error("Solana did not give the time of its latest block.");
  return { ethereumNow: head.timestamp, solanaNow, claimWindow: config.claimWindow.toNumber(), slot };
}

/**
 * How far before the earliest settlement a retirement's deadline must fall: a tenth of the claim window, for a step of either
 * chain's clock. On the release's seven-day window it is most of a day; on a test chain's window of seconds, one second
 * (Grok's audit of b7f35cf). A route read from a slot behind the clock's is not left to it: that read is refused
 * (`routeAsOf`; Grok's audit of 3a15c10).
 */
export const settlementMargin = (claimWindow: number): number => Math.max(1, Math.floor(claimWindow / 10));

/** Why a deployment's retirement span is too long for this claim window, or null. */
export function deadlineSpanProblem(spanSeconds: number, claimWindow: number): string | null {
  const margin = settlementMargin(claimWindow);
  if (spanSeconds + margin <= claimWindow) return null;
  return `This deployment lets a retirement arrive up to ${spanSeconds} s after it is prepared, and the Gateway's claim window is ${claimWindow} s: a retirement must land at least ${margin} s (a tenth of the window) before any settlement could be made.`;
}

/**
 * The deadline a retirement prepared now carries, or why none is safe. It is the source chain's time plus the
 * deployment's span, and it must fall a margin before the earliest moment a "nothing arrived" statement could settle this
 * migration: the route is still open, so it closes at Solana's time now at the earliest, and settles a claim window
 * after that. The program compares an Ethereum statement's block time with that Solana-counted cutoff, so the check is
 * made the same way: whatever this computer's clock says, and however far the two chains' clocks drift, a retirement
 * that lands at all lands before any settlement can be made (Codex's note on c28b2a1).
 */
export function retirementDeadline(clocks: ChainClocks, deadlineSeconds: number): { deadline: bigint } | { reason: string } {
  const deadline = clocks.ethereumNow + BigInt(deadlineSeconds);
  const earliestSettlement = BigInt(clocks.solanaNow) + BigInt(clocks.claimWindow);
  const margin = BigInt(settlementMargin(clocks.claimWindow));
  if (deadline + margin > earliestSettlement) {
    return {
      reason:
        `A retirement prepared now could land as late as ${deadline} (Ethereum time), not ${margin} s before the earliest settlement at ${earliestSettlement} (Solana time plus the claim window). ` +
        "The chains' clocks are too far apart, or the deployment's deadline is too long. Nothing is offered.",
    };
  }
  return { deadline };
}

/** How many times to ask again for the route as of the clock's slot, a little under half a second apart. */
const ROUTE_TRIES = 10;

/**
 * The route as Solana had it at `slot` or later, at the commitment the clock was read at (confirmed), whatever the caller's
 * connection defaults to; or why it cannot be read so. Read from an older slot, or a finalized one, it could still show a route
 * open that its creator closed after the clock's reading, and its settlement cutoff would be earlier than the deadline's check
 * assumed (Grok's audit of 3a15c10).
 */
async function routeAsOf(program: ReturnType<typeof gatewayProgram>, routeKey: PublicKey, slot: number | undefined, wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))) {
  for (let i = 0; i < ROUTE_TRIES; i++) {
    if (i) await wait(400);
    const { data, context } = await program.account.route.fetchNullableAndContext(routeKey, "confirmed");
    if (slot === undefined || context.slot >= slot) return { account: data };
  }
  return { behind: true as const };
}

/** How long to wait for Solana to finalize a registration: it takes about 13 seconds. */
const FINALITY_TRIES = 30;

/**
 * Whether Solana has finalized a migration's registration. A retirement cannot be undone, so it waits for that: a
 * registration that is only confirmed could still be dropped with its block (Codex review of 45daf32).
 */
export async function registrationFinal(flow: Pick<FlowDeps, "connection">, ledger: PublicKey, wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<boolean> {
  for (let i = 0; i < FINALITY_TRIES; i++) {
    if (i) await wait(1_000);
    if (await flow.connection.getAccountInfo(ledger, "finalized")) return true;
  }
  return false;
}

/**
 * Why retiring `quantity` of `tokenId` for `recipient` must not be offered now; null when everything its claim needs is
 * in place. `registering`: the check before `reserve_migration`, which comes first (the migration is not registered
 * yet, and nothing is retired yet). `holder`: the Ethereum wallet the retirement is sent from, for the check that the
 * transfer moves copies that exist and mints none (Codex review of 31012d2, C1); the retirement itself always names it.
 */
export async function retirementBlocker(
  flow: FlowDeps,
  route: DeploymentRoute,
  tokenId: bigint,
  quantity: bigint,
  recipient: PublicKey,
  options: { registering?: boolean; holder?: Address; asOfSlot?: number } = {},
): Promise<RetirementBlocker | null> {
  const d = flow.deployment;
  const program = gatewayProgram(flow.connection);
  const at = gatewayAddresses(program.programId);
  const routeKey = new PublicKey(route.route);

  // The route on chain is the deployment's: same address, collection and source; read no earlier than the clocks were.
  const read = await routeAsOf(program, routeKey, options.asOfSlot);
  if ("behind" in read) return { reason: `Solana's RPC node answered for ${route.name}'s route only from a slot before the one its clock was read at, so whether the route is still open is not known. Nothing is offered; try again in a moment.`, param: "route" };
  const account = read.account;
  if (!account) return { reason: `${route.name}'s route ${route.route} is not registered with this Gateway on chain, so nothing retired for it could be claimed.`, param: "route" };
  if (!at.route(new PublicKey(route.collection)).equals(routeKey) || account.collection.toBase58() !== route.collection) {
    return { reason: `${route.name}'s route and collection in this app's deployment do not match the chain. Nothing is offered until they do.`, param: "route" };
  }
  const standard = "erc721" in account.kind ? "ERC-721" : "ERC-1155";
  if (BigInt(account.chainId.toString()) !== BigInt(d.ethereum.chainId) || getAddress(`0x${hex(account.contract)}`) !== getAddress(route.contract) || standard !== route.standard) {
    return { reason: `${route.name}'s route on chain is for another source contract than this app's deployment names.`, param: "route" };
  }
  if (account.paused) return { reason: `${route.name}'s route is paused by the Gateway's admin, so retiring is not offered until it resumes.`, param: "route" };
  if (account.closedAt.toNumber() > 0) {
    return { reason: `${route.name}'s route was closed by its creator on ${when(account.closedAt.toNumber())}: claims for earlier retirements stay open, but no new retirement is offered.`, param: "route" };
  }

  // Retirements go through the Gateway's router, whose deadline keeps a late transfer from ever arriving after the
  // claim window (Codex review of 1889b20, S1): it must be the pinned router, and its deadline shorter than the window.
  const router = d.ethereum.retirementRouter;
  if (!isRetirementRouter(await flow.eth.getCode({ address: router }))) {
    return { reason: `This app's retirement router ${router} is not the Gateway's router (its code differs, or there is none). Nothing is offered: a token sent there might not be forwarded.`, param: "route" };
  }
  const span = deadlineSpanProblem(d.ethereum.retireDeadlineSeconds, (await program.account.config.fetch(at.config, "confirmed")).claimWindow.toNumber());
  if (span) return { reason: `${span} Nothing is offered.`, param: "route" };

  // The route holds its collection, so the Gateway can mint into it until the route is sealed.
  const collection = await readRouteCollection(flow.connection.rpcEndpoint, route.collection, route.route);
  if (!collection) return { reason: `${route.name}'s collection ${route.collection} is not on chain.`, param: "route" };
  if (collection.state !== "open" || collection.problems.length > 0) {
    return { reason: `${route.name}'s collection is ${collection.state}${collection.problems.length ? `: ${collection.problems.join(" ")}` : ""} No successor could be minted into it, so retiring is not offered.`, param: "route" };
  }

  // The approved metadata is in a set the Gateway holds, under the route's own root.
  const piece = approvedPiece(d, route, tokenId);
  if (!piece) return { reason: `The creator has not approved a successor for token ${tokenId} on this route, so it cannot be migrated yet.`, param: "tokenId" };
  // The claim's own limits, in UTF-8 bytes as the program counts them: approved metadata past them could never be claimed.
  const tooLong = claimLimitProblem(piece.piece.name, piece.piece.uri, piece.proof.length);
  if (tooLong) return { reason: `Token ${tokenId}'s approved metadata could not be claimed: ${tooLong} Nothing is offered until the creator approves metadata that fits.`, param: "tokenId" };
  const set = await program.account.metadataSet.fetchNullable(at.metadataSet(routeKey, piece.setIndex));
  if (!set) return { reason: `The approval for token ${tokenId} (metadata set ${piece.setIndex}) is not on chain, so its claim would fail. Nothing is offered.`, param: "tokenId" };
  const leaf = metadataLeafHash({ route: routeKey.toBytes(), source: sourceOf(d, route, tokenId), name: piece.piece.name, uri: piece.piece.uri, contentHash: piece.contentSha256 });
  if (!verifyMerkleProof(leaf, piece.proof, Uint8Array.from(set.root))) {
    return { reason: `Token ${tokenId}'s approved metadata in this app does not match metadata set ${piece.setIndex} on chain, so its claim would fail. Nothing is offered.`, param: "tokenId" };
  }

  // Never more at the retirement address than the Gateway will mint for this token.
  const limit = copyLimit(account.kind as RouteKind, account.creator, tokenId);
  if ("reason" in limit) return { reason: limit.reason, param: "tokenId" };
  const status = await migrationStatus(flow, route, recipient, tokenId);
  // Registered on Solana first: only a registered migration can be claimed, and it holds the route open until it is
  // settled (Codex re-review R1).
  if (options.registering && status.registered) return { reason: `This migration of token ${tokenId} is registered already.`, param: "tokenId" };
  if (!options.registering && !status.registered) {
    return { reason: `Register this migration on Solana first: only a registered migration can be claimed, and the route cannot be sealed before it is.`, param: "tokenId" };
  }
  if (status.settled) return { reason: `This migration of token ${tokenId} is settled: nothing more can be claimed for it.`, param: "tokenId" };
  if (!options.registering && !(await registrationFinal(flow, at.ledger(status.retirementAddress)))) {
    return { reason: "Solana has not finalized this migration's registration yet, and a retirement cannot be undone. Nothing is offered; try again in a minute.", param: "tokenId" };
  }
  const there = status.heldNow > status.claimed ? status.heldNow : status.claimed;
  if (there + quantity > limit.limit) {
    return { reason: `Token ${tokenId} can have at most ${limit.limit} ${limit.limit === 1n ? "successor" : "successors"}, and ${there} ${there === 1n ? "is" : "are"} already retired for this wallet; retiring ${quantity} more would leave the extra unclaimable.`, param: "quantity" };
  }

  // On the Shared Storefront a transfer of copies the creator has not minted yet mints them inside itself, with the
  // transfer's data, and the Storefront keeps that data as the token's URI: the router's destination and deadline
  // would replace the token's metadata link on Ethereum. So nothing may be left to mint from this wallet, not only the
  // copies to retire: a copy that leaves it after this check would otherwise be minted again inside the retirement
  // (Codex re-review of c791668, C2). With none left that mint reverts the retirement. See storefront-mint.ts.
  if (options.holder && route.standard === "ERC-1155") {
    const unminted = await mintCapacity(flow.eth, route.contract, options.holder, tokenId);
    if (unminted > 0n) {
      return {
        reason:
          `${unminted} ${unminted === 1n ? "copy" : "copies"} of token ${tokenId} ${unminted === 1n ? "is" : "are"} not minted yet and can be minted from this wallet. A retirement from it could mint ${unminted === 1n ? "it" : "them"} inside itself, and the Storefront would replace the token's metadata link with the router's data. ` +
          "Mint the rest of the edition into your wallet first, then retire.",
        param: "quantity",
      };
    }
  }

  // A threshold of the Gateway's attesters answer, and read this source.
  const gateway = await gatewayExpectation(flow);
  const { usable, outcomes } = await readyAttesters(d.attesterUrls, gateway, { timeoutMs: 8_000 });
  const serving = usable.filter((a) => a.health.sources.some((s) => getAddress(s.contract) === getAddress(route.contract) && s.standard === route.standard));
  if (serving.length < gateway.threshold) {
    const why = [...new Set(outcomes.flatMap((o) => (o && !o.ok ? [o.reason] : [])))].join(" / ");
    const notServing = usable.length - serving.length;
    return {
      reason:
        `Only ${serving.length} of the Gateway's attesters are reachable and read ${route.name}'s contract, and a claim needs ${gateway.threshold}. Retiring now would leave the successor waiting, so it is not offered.` +
        `${notServing ? ` ${notServing} reachable ${notServing === 1 ? "attester does" : "attesters do"} not read this contract.` : ""}${why ? ` ${why}` : ""}`,
      param: "attesters",
    };
  }
  return null;
}

export interface Retirement {
  route: DeploymentRoute;
  /** The Ethereum wallet that holds the token and will sign. */
  from: Address;
  /** The Solana wallet its successor is for. */
  recipient: PublicKey;
  tokenId: bigint;
  quantity: bigint;
}

export interface PreparedRetirement {
  transaction: EvmTransactionRequest;
  /** The last second, by Ethereum's clock, at which the router still forwards it. */
  deadline: bigint;
}

const RETIRE_ABI = {
  "ERC-721": parseAbi(["function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)"]),
  "ERC-1155": parseAbi(["function safeTransferFrom(address from, address to, uint256 id, uint256 value, bytes data)"]),
};

/**
 * The retirement's transaction, and only here: `from` sends `quantity` of the token to the retirement router (GATEWAY-SPEC
 * §3) with the standard's safe transfer, naming its retirement address and the deadline. The router forwards it in the same
 * transaction, or, if it reaches the chain after the deadline, reverts it: the token stays put. It checks nothing, so it is
 * not exported: bytes from it are either returned by `prepareRetirement` or compared by `retirementStillSafe`.
 */
function encodeRetirement(d: MigrationDeployment, r: Retirement, deadline: bigint): EvmTransactionRequest {
  const forward = routerData(retirementAddressFor(d, r.route, r.recipient, r.tokenId), deadline);
  const router = d.ethereum.retirementRouter;
  const data =
    r.route.standard === "ERC-721"
      ? encodeFunctionData({ abi: RETIRE_ABI["ERC-721"], functionName: "safeTransferFrom", args: [r.from, router, r.tokenId, forward] })
      : encodeFunctionData({ abi: RETIRE_ABI["ERC-1155"], functionName: "safeTransferFrom", args: [r.from, router, r.tokenId, r.quantity, forward] });
  return { chainId: BigInt(d.ethereum.chainId), from: getAddress(r.from), to: r.route.contract, data, value: 0n };
}

/**
 * Why `prepared.transaction` is not the retirement `r` with `prepared.deadline`, or null when it is, field for field. What
 * is checked must be what is signed: other bytes with the same checks behind them could carry a later deadline, or another
 * recipient or token that was never checked (Grok's audit of b7f35cf).
 */
export function retirementBytesProblem(d: MigrationDeployment, r: Retirement, prepared: PreparedRetirement): string | null {
  const expected = encodeRetirement(d, r, prepared.deadline);
  const t = prepared.transaction;
  const differ = [
    t.chainId !== expected.chainId && "chain",
    getAddress(t.from) !== expected.from && "sender",
    getAddress(t.to) !== getAddress(expected.to) && "contract",
    t.data.toLowerCase() !== expected.data.toLowerCase() && "call",
    t.value !== expected.value && "value",
  ].filter(Boolean);
  return differ.length ? `The transaction to sign is not this retirement: its ${differ.join(", ")} ${differ.length === 1 ? "differs" : "differ"}.` : null;
}

const quantityProblem = (r: Retirement): RetirementBlocker | null =>
  r.quantity < 1n || (r.route.standard === "ERC-721" && r.quantity !== 1n) ? { reason: `${r.quantity} of token ${r.tokenId} cannot be retired.`, param: "quantity" } : null;

/**
 * The retirement to sign, or why there is none. It is returned only when nothing stands in the way of its claim: every
 * check of `retirementBlocker`, with the wallet that signs, and a deadline a margin before any settlement could be made.
 */
export async function prepareRetirement(flow: FlowDeps, r: Retirement): Promise<PreparedRetirement | RetirementBlocker> {
  const bad = quantityProblem(r);
  if (bad) return bad;
  // The clocks first: the route is seen open as of their slot or later, so it closes no sooner than the Solana time they give.
  const clocks = await chainClocks(flow);
  const blocker = await retirementBlocker(flow, r.route, r.tokenId, r.quantity, r.recipient, { holder: r.from, asOfSlot: clocks.slot });
  if (blocker) return blocker;
  const timed = retirementDeadline(clocks, flow.deployment.ethereum.retireDeadlineSeconds);
  if ("reason" in timed) return { reason: timed.reason, param: "route" };
  return { transaction: encodeRetirement(flow.deployment, r, timed.deadline), deadline: timed.deadline };
}

/**
 * Why a prepared retirement must not be signed any more, or null. The transaction must be the retirement's own bytes, and a
 * route can be paused or closed, attesters go down, or the deadline pass, between preparing it and the wallet signing it.
 */
export async function retirementStillSafe(flow: FlowDeps, r: Retirement, prepared: PreparedRetirement): Promise<RetirementBlocker | null> {
  const bad = quantityProblem(r);
  if (bad) return bad;
  const bytes = retirementBytesProblem(flow.deployment, r, prepared);
  if (bytes) return { reason: bytes, param: "route" };
  const clocks = await chainClocks(flow);
  // By the source chain's clock (a block after it would be refused), never this computer's.
  if (clocks.ethereumNow >= prepared.deadline) return { reason: "This retirement's deadline has passed on Ethereum, so the router would refuse it. Review it again.", param: "route" };
  const earliestSettlement = BigInt(clocks.solanaNow) + BigInt(clocks.claimWindow);
  if (prepared.deadline + BigInt(settlementMargin(clocks.claimWindow)) > earliestSettlement) return { reason: "This retirement could land too close to a settlement of its migration. Review it again.", param: "route" };
  return retirementBlocker(flow, r.route, r.tokenId, r.quantity, r.recipient, { holder: r.from, asOfSlot: clocks.slot });
}
