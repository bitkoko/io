// The attester's side of the Gateway specification (docs/GATEWAY-SPEC.md §4): read a balance statement from Ethereum
// under every rule the spec sets, sign it with ed25519, and verify a set of signatures the way the Gateway will.
// The Solana program does the same verification with the ed25519 precompile; this module is what the test bed
// (protocol/gateway/test-bed) runs against a real EVM, and what an attester service will run against Ethereum.
import { ed25519 } from "@noble/curves/ed25519";
import { hexToBytes, parseAbi, type Address, type PublicClient } from "viem";
import { balanceStatementDigest, type BalanceStatement, type SourceToken } from "./gateway-encoding";
import { sameAddress } from "./shared-storefront";

export type AttesterClient = Pick<PublicClient, "getBlock" | "readContract" | "getLogs" | "getCode">;

const TOKEN_ABI = parseAbi([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function balanceOfBatch(address[] owners, uint256[] ids) view returns (uint256[])",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
  "event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)",
  "event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)",
]);
const U64_MAX = (1n << 64n) - 1n;

export type StatementResult =
  | { ok: true; statement: BalanceStatement }
  /** `incident`: the outflow rule fired. Nothing about this address may be signed until a human resolves it. */
  | { ok: false; reason: string; incident?: boolean };

export interface StatementRequest {
  source: SourceToken;
  holder: Address;
  /** A specific block; default the finalized block. Must not be newer than the finalized block. */
  block?: bigint;
  /** For a deadline statement (§7): the statement is about the last block at or before this time. */
  deadline?: bigint;
  /** Where the outflow search starts: a block before the contract's first route was opened (§4). Default 0. */
  outflowFrom?: bigint;
}

async function finalizedBlock(client: AttesterClient) {
  return client.getBlock({ blockTag: "finalized" });
}

/** The last block at or before `deadline`, searched among blocks up to `finalized`. */
async function lastBlockAtOrBefore(client: AttesterClient, deadline: bigint, finalized: bigint): Promise<bigint | null> {
  let lo = 0n;
  let hi = finalized;
  if ((await client.getBlock({ blockNumber: 0n })).timestamp > deadline) return null;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if ((await client.getBlock({ blockNumber: mid })).timestamp <= deadline) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}

/** A provider's refusal of a block range as too wide. Public providers cap eth_getLogs (10,000 blocks, 100 blocks…). */
const TOO_WIDE = /range|limit|exceed|too (many|large|big) (blocks|results|logs)|response size|block span/i;
/** A provider asking for fewer requests: the range is fine, so it is asked for again after a wait, never narrowed. */
const TOO_FAST = /rate.?limit|too many requests|requests? per (second|minute)|per second capacity|status:? 429/i;
/** How long the scan waits each time a provider asks for fewer requests; after the last it fails. */
const WAITS_MS = [1_000, 2_000, 4_000, 8_000];
const errorText = (e: unknown) => {
  const err = e as { details?: string; shortMessage?: string; message?: string };
  return [err.details, err.shortMessage, err.message].filter(Boolean).join(" ");
};
/** The widest window each provider last accepted, so a scan does not rediscover it every time. */
const acceptedWindow = new WeakMap<object, bigint>();
const MIN_WINDOW = 100n;

/**
 * Runs `query` over every block from `from` to `to`, in windows the provider accepts: it starts wide, halves the
 * window whenever the provider refuses a range as too wide, waits when it asks for fewer requests, and fails on any
 * other error. No block is skipped: a window is advanced past only after its query succeeded.
 */
export async function scanInWindows<T>(
  provider: object,
  from: bigint,
  to: bigint,
  query: (range: { fromBlock: bigint; toBlock: bigint }) => Promise<T[]>,
  startWindow = 50_000n,
  wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
): Promise<T[]> {
  const found: T[] = [];
  let waited = 0;
  let window = acceptedWindow.get(provider) ?? startWindow;
  for (let at = from; at <= to; ) {
    const end = at + window - 1n < to ? at + window - 1n : to;
    try {
      found.push(...(await query({ fromBlock: at, toBlock: end })));
      acceptedWindow.set(provider, window);
      at = end + 1n;
      waited = 0;
    } catch (e) {
      if (TOO_FAST.test(errorText(e))) {
        if (waited === WAITS_MS.length) throw e;
        await wait(WAITS_MS[waited++]);
        continue;
      }
      if (window <= MIN_WINDOW || !TOO_WIDE.test(errorText(e))) throw e;
      window = window / 2n > MIN_WINDOW ? window / 2n : MIN_WINDOW;
    }
  }
  return found;
}

/** Whether a contract read failed because the call reverted (the token has no owner), not because the provider did. */
function isRevert(e: unknown): boolean {
  for (let err = e as { name?: string; cause?: unknown } | undefined; err; err = err.cause as typeof err) {
    if (err.name === "ContractFunctionRevertedError") return true;
  }
  return false;
}

/** How much of the token `holder` held at `blockNumber`, by one provider. A provider failure throws. */
async function quantityAt(client: AttesterClient, source: SourceToken, holder: Address, blockNumber: bigint): Promise<bigint> {
  if (source.standard === "ERC-721") {
    try {
      const owner = await client.readContract({ address: source.contract, abi: TOKEN_ABI, functionName: "ownerOf", args: [source.tokenId], blockNumber });
      return sameAddress(owner, holder) ? 1n : 0n;
    } catch (e) {
      if (isRevert(e)) return 0n; // no such token, or no owner: it holds nothing
      throw e;
    }
  }
  // balanceOfBatch, never balanceOf: on the Shared Storefront balanceOf adds the copies not minted yet for whoever has the
  // token's creator role, and a creator can give that role to a retirement address (Grok review, E1). balanceOfBatch counts
  // minted copies only; on any other reviewed ERC-1155 the two are the same.
  const [held] = await client.readContract({ address: source.contract, abi: TOKEN_ABI, functionName: "balanceOfBatch", args: [[holder], [source.tokenId]], blockNumber });
  return held;
}

/** Every transfer of the token out of `holder` from `from` to `to`, by one provider, paged. */
async function outflowsOf(client: AttesterClient, source: SourceToken, holder: Address, from: bigint, to: bigint) {
  if (source.standard === "ERC-721") {
    return scanInWindows(client, from, to, (range) => client.getLogs({ address: source.contract, event: TOKEN_ABI[2], args: { from: holder, tokenId: source.tokenId }, ...range }));
  }
  return [
    ...(await scanInWindows(client, from, to, (range) => client.getLogs({ address: source.contract, event: TOKEN_ABI[3], args: { from: holder }, ...range }))).filter((l) => l.args.id === source.tokenId),
    ...(await scanInWindows(client, from, to, (range) => client.getLogs({ address: source.contract, event: TOKEN_ABI[4], args: { from: holder }, ...range }))).filter((l) => l.args.ids?.includes(source.tokenId)),
  ];
}

/** No transfer was ever made from here: an address to search for when only the search itself is in question. */
const NOBODY = "0x00000000000000000000000000626974626f6b6f" as const;

/**
 * Why a provider cannot make the whole outflow search a statement about this source needs, from `from` to its finalized head;
 * null when it can. A `from` after that head is a mistake in the configuration: there would be nothing to search. Some keep
 * only recent logs or allow few requests: they answer everything else, and then no statement can be signed. A public provider
 * is often a pool of servers that differ in this, so one block is not enough to ask for.
 */
export async function outflowSearchProblem(client: AttesterClient, source: Pick<SourceToken, "chainId" | "contract" | "standard">, from: bigint): Promise<string | null> {
  try {
    const head = (await finalizedBlock(client)).number!;
    if (from > head) return `has finalized block ${head}, and the search of ${source.contract}'s logs is set to start after it, at block ${from}`;
    await outflowsOf(client, { ...source, tokenId: 0n }, NOBODY, from, head);
    return null;
  } catch {
    return `could not search ${source.contract}'s logs from block ${from}`;
  }
}

/**
 * Why `from` does not start the outflow search on `contract` at its creation, or null. The search reaches back to the
 * contract's creation, so every privileged move of every copy is inside it: a block that was final before the contract's first
 * route opened is not enough, since the program accepts a collection whose key was known before its route, and with it the
 * retirement address (Grok's audit of b7f35cf). So the contract had no code at the block before `from`, and has code at `from`
 * itself: a provider that answers "no code" for old state it does not keep answers so at both, and is refused, where the first
 * answer alone would pass (Grok's audit of 3a15c10). A start at block 0 needs no check; any later one needs a provider that
 * keeps old state.
 *
 * A contract cleared and created again at its address (a pre-Dencun SELFDESTRUCT, or one created and cleared in a single
 * transaction since) starts again from empty storage, so the balance a statement reads holds nothing of the earlier one's
 * moves, and the search starts at the later creation.
 */
export async function searchStartProblem(client: AttesterClient, contract: Address, from: bigint): Promise<string | null> {
  if (from === 0n) return null;
  const has = (code: string | undefined) => Boolean(code && code !== "0x");
  let before: string | undefined;
  let at: string | undefined;
  try {
    [before, at] = await Promise.all([client.getCode({ address: contract, blockNumber: from - 1n }), client.getCode({ address: contract, blockNumber: from })]);
  } catch {
    return `could not say whether ${contract} existed at blocks ${from - 1n} and ${from}, where its search for outflows starts. That needs a provider that keeps old state; or set fromBlock to 0`;
  }
  if (has(before)) return `has ${contract}'s code at block ${from - 1n}, so a search for outflows that starts at block ${from} would miss whatever moved before it. Set fromBlock to the block that created the contract`;
  if (!has(at)) return `has no code for ${contract} at block ${from}, so it cannot show that the contract was created there. Set fromBlock to the block that created the contract, with a provider that keeps old state; or set fromBlock to 0`;
  return null;
}

/**
 * Every rule of §4: finality, the balance, the outflow rule, and for deadlines the next block, each read from two
 * independent providers that must agree. The block is one both call final; its header, the balance at it and the
 * outflow search must match on both. Any disagreement, or a provider failing, signs nothing: one faulty provider can
 * stop a statement but cannot shape one.
 */
export async function readBalanceStatement(primary: AttesterClient, secondary: AttesterClient, request: StatementRequest): Promise<StatementResult> {
  const { source, holder } = request;
  const [finalA, finalB] = await Promise.all([finalizedBlock(primary), finalizedBlock(secondary)]);
  // Final on both: the lower of the two finalized heads.
  const finalized = finalA.number! < finalB.number! ? finalA.number! : finalB.number!;
  let blockNumber: bigint;
  let nextBlockTimestamp = 0n;
  if (request.deadline !== undefined) {
    const last = await lastBlockAtOrBefore(primary, request.deadline, finalized);
    if (last === null) return { ok: false, reason: "No block exists at or before the deadline." };
    if (last + 1n > finalized) return { ok: false, reason: "The block after the deadline is not final on both providers yet, so the last block before it is not known for good." };
    // Both boundary blocks must be the same on both providers: the one at or before the deadline and the next.
    const [nextA, nextB] = await Promise.all([primary.getBlock({ blockNumber: last + 1n }), secondary.getBlock({ blockNumber: last + 1n })]);
    if (nextA.hash !== nextB.hash || nextA.timestamp !== nextB.timestamp) return { ok: false, reason: `The providers disagree about block ${last + 1n}.` };
    if (nextA.timestamp <= request.deadline) return { ok: false, reason: `Block ${last + 1n} is not after the deadline.` };
    blockNumber = last;
    nextBlockTimestamp = nextA.timestamp;
  } else {
    blockNumber = request.block ?? finalized;
    if (blockNumber > finalized) return { ok: false, reason: `Block ${blockNumber} is not final on both providers (final on both: ${finalized}).` };
  }

  // Nobody looked at what left the address before the search starts, so no statement is made about a block before it. A start
  // past the finalized head made every search empty, and passed (Grok's audit of 7deeb9a).
  const from = request.outflowFrom ?? 0n;
  if (from > blockNumber) return { ok: false, reason: `Block ${blockNumber} is before block ${from}, where the search for outflows starts, so nothing can be said about it.` };

  // Two independent providers must agree on the block before anything about it is signed.
  const [a, b] = await Promise.all([primary.getBlock({ blockNumber }), secondary.getBlock({ blockNumber })]);
  if (a.hash !== b.hash || a.timestamp !== b.timestamp) return { ok: false, reason: `The providers disagree about block ${blockNumber}.` };
  if (request.deadline !== undefined && a.timestamp > request.deadline) return { ok: false, reason: `Block ${blockNumber} is after the deadline.` };

  // And on the balance at it.
  const [quantity, quantityB] = await Promise.all([quantityAt(primary, source, holder, blockNumber), quantityAt(secondary, source, holder, blockNumber)]);
  if (quantity !== quantityB) return { ok: false, reason: `The providers disagree about the balance at block ${blockNumber} (${quantity} and ${quantityB}).` };
  if (quantity > U64_MAX) return { ok: false, reason: "The balance does not fit in 64 bits." };

  // The outflow rule: an address nobody holds a key for can only send if a privileged party moved its tokens.
  // Searched on both providers, each up to its own finalized head (not only up to the statement's block), so a
  // later move is caught too. Paged, because public providers cap how many blocks one log query may cover.
  const [outA, outB] = await Promise.all([outflowsOf(primary, source, holder, from, finalA.number!), outflowsOf(secondary, source, holder, from, finalB.number!)]);
  // Seen by one provider and not the other: nothing is signed, and nothing is kept either. An incident is final, so one
  // faulty or lagging provider must not be able to make one (Grok review, E2). A real outflow shows on both soon.
  if (outA.length > 0 !== outB.length > 0) {
    return { ok: false, reason: `The providers disagree about whether ${holder} ever sent this token. Nothing is signed; ask again in a few minutes.` };
  }
  if (outA.length > 0) {
    const first = outA[0];
    return {
      ok: false,
      incident: true,
      reason: `The outflow rule: ${holder} sent this token in block ${first.blockNumber} (transaction ${first.transactionHash}). Only a privileged party could have; nothing about this address will be signed.`,
    };
  }

  return {
    ok: true,
    statement: { ...source, holder, quantity, blockNumber, blockHash: a.hash!, blockTimestamp: a.timestamp, nextBlockTimestamp },
  };
}

export interface StatementSignature {
  publicKey: Uint8Array;
  signature: Uint8Array;
}

/** Signs the statement's digest (§4) with an attester's ed25519 secret key (32 bytes). */
export function signStatement(statement: BalanceStatement, secretKey: Uint8Array): StatementSignature {
  const digest = hexToBytes(balanceStatementDigest(statement));
  return { publicKey: ed25519.getPublicKey(secretKey), signature: ed25519.sign(digest, secretKey) };
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** What the Gateway checks (§4, step 1): at least `threshold` distinct attesters from `attesters` signed this digest. */
export function verifyStatement(statement: BalanceStatement, signatures: StatementSignature[], attesters: Uint8Array[], threshold: number): { ok: boolean; valid: number; reason?: string } {
  const digest = hexToBytes(balanceStatementDigest(statement));
  const counted: Uint8Array[] = [];
  for (const { publicKey, signature } of signatures) {
    if (!attesters.some((a) => same(a, publicKey))) continue;
    if (counted.some((c) => same(c, publicKey))) continue;
    if (ed25519.verify(signature, digest, publicKey)) counted.push(publicKey);
  }
  return counted.length >= threshold ? { ok: true, valid: counted.length } : { ok: false, valid: counted.length, reason: `${counted.length} valid attester signatures, ${threshold} required.` };
}

/** §7: a statement settles an offer of `amount` with this deadline. */
export const settles = (s: BalanceStatement, amount: bigint, deadline: bigint) => s.quantity >= amount && s.blockTimestamp <= deadline;
/** §7: a statement releases it: the last block at or before the deadline held less than the amount. */
export const releases = (s: BalanceStatement, amount: bigint, deadline: bigint) => s.quantity < amount && s.blockTimestamp <= deadline && s.nextBlockTimestamp > deadline;
