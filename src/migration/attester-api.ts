// The attester service's wire format and its client (docs/GATEWAY-SPEC.md §4 and §13). The service is in
// protocol/gateway/attester; this module is what both sides share, and what a browser or relayer runs to collect a
// threshold of signatures.
//
// A client never names the holder. It names a retirement (purpose, target, recipient, token), and each attester
// derives the retirement address itself for the one Gateway deployment it serves, so no attester signs about an
// address someone may hold a key for. The client asks every attester about the same block, checks every answer
// against the statement it expects, and keeps only signatures over one statement that a threshold of the Gateway's
// configured attesters signed.
import { ed25519 } from "@noble/curves/ed25519";
import { PublicKey } from "@solana/web3.js";
import { getAddress, hexToBytes, isAddress, isHex, type Address, type Hex } from "viem";
import { verifyStatement, type StatementSignature } from "./attester";
import { balanceStatementDigest, retirementAddressV2, type BalanceStatement, type SourceStandard, type SourceToken } from "./gateway-encoding";

export const ATTESTER_API = "bitkoko-attester-v1";
/** The most signatures one `record_statement` transaction carries (GATEWAY-SPEC §12). */
export const MAX_SIGNATURES_PER_RECORD = 6;
/** A development chain (anvil, hardhat), the only one an attester may read through a single provider. */
export const LOCAL_CHAIN_ID = 31337n;
const U64_MAX = (1n << 64n) - 1n;
const U256_MAX = (1n << 256n) - 1n;
const STANDARDS: SourceStandard[] = ["ERC-721", "ERC-1155"];

/** A request for a statement about one retirement. Every number is a decimal string, every Solana key base58. */
export interface RetirementRequestWire {
  purpose: "migrate";
  /** The Route account. */
  target: string;
  recipient: string;
  chainId: string;
  contract: string;
  tokenId: string;
  /** Default: the attester's finalized block. */
  block?: string;
  /**
   * For settling a registered migration on a closed route (GATEWAY-SPEC §8): sign even if nothing arrived. Without
   * it, a statement saying 0 is refused, since a claim cannot use one and it is most often a transfer not final yet.
   */
  settle?: boolean;
}

export interface StatementWire {
  chainId: string;
  contract: Address;
  standard: SourceStandard;
  tokenId: string;
  holder: Address;
  quantity: string;
  blockNumber: string;
  blockHash: Hex;
  blockTimestamp: string;
  nextBlockTimestamp: string;
}

export interface SignedStatementWire {
  statement: StatementWire;
  digest: Hex;
  /** The attester's ed25519 key, base58. */
  publicKey: string;
  signature: Hex;
}

/** 422: the attester read the request and will not sign. `incident`: the outflow rule fired for this address. */
export interface RefusalWire {
  refused: string;
  incident?: boolean;
}

export interface AttesterHealth {
  api: string;
  publicKey: string;
  chainId: string;
  gateway: { programId: string; genesisHash: string };
  finalizedBlock: string;
  sources: { contract: Address; standard: SourceStandard }[];
  incidents: number;
  /** Whether the two Ethereum URLs are two providers' (§4). An attester starts without that on a local chain only. */
  providersDistinct: boolean;
}

export interface RetirementRequest {
  purpose: "migrate";
  target: PublicKey;
  recipient: PublicKey;
  chainId: bigint;
  contract: Address;
  tokenId: bigint;
  block?: bigint;
  settle?: boolean;
}

// --- Strict parsing: everything that crosses the wire is checked before use. ---

const object = (value: unknown, what: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${what} must be an object.`);
  return value as Record<string, unknown>;
};

export function decimal(value: unknown, what: string, max = U256_MAX): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(value)) throw new Error(`${what} must be a decimal string.`);
  const n = BigInt(value);
  if (n > max) throw new Error(`${what} is too large.`);
  return n;
}

export function evmAddress(value: unknown, what: string): Address {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) throw new Error(`${what} must be an Ethereum address.`);
  return getAddress(value);
}

export function solanaKey(value: unknown, what: string): PublicKey {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) throw new Error(`${what} must be a base58 Solana address.`);
  try {
    const key = new PublicKey(value);
    if (key.toBase58() !== value) throw new Error();
    return key;
  } catch {
    throw new Error(`${what} must be a base58 Solana address.`);
  }
}

const hexBytes = (value: unknown, size: number, what: string): Hex => {
  if (typeof value !== "string" || !isHex(value, { strict: true }) || value.length !== 2 + size * 2) throw new Error(`${what} must be ${size} bytes of hex.`);
  return value.toLowerCase() as Hex;
};

const standard = (value: unknown, what: string): SourceStandard => {
  if (!STANDARDS.includes(value as SourceStandard)) throw new Error(`${what} must be ERC-721 or ERC-1155.`);
  return value as SourceStandard;
};

export function parseRetirementRequest(body: unknown): RetirementRequest {
  const o = object(body, "The request");
  const known = ["purpose", "target", "recipient", "chainId", "contract", "tokenId", "block", "settle"];
  const unknown = Object.keys(o).filter((k) => !known.includes(k));
  // An unknown field is refused rather than ignored: a client sending "holder" must learn it is not used.
  if (unknown.length) throw new Error(`Unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}.`);
  if (o.purpose !== "migrate") throw new Error('The purpose must be "migrate" (reward statements come with Bins amendment A4).');
  return {
    purpose: "migrate",
    target: solanaKey(o.target, "The target (the route)"),
    recipient: solanaKey(o.recipient, "The recipient"),
    chainId: decimal(o.chainId, "The chain ID", U64_MAX),
    contract: evmAddress(o.contract, "The contract"),
    tokenId: decimal(o.tokenId, "The token ID"),
    block: o.block === undefined ? undefined : decimal(o.block, "The block", U64_MAX),
    ...(o.settle === undefined ? {} : { settle: (() => {
      if (typeof o.settle !== "boolean") throw new Error("settle must be true or false.");
      return o.settle;
    })() }),
  };
}

export const retirementRequestToWire = (r: RetirementRequest): RetirementRequestWire => ({
  purpose: r.purpose,
  target: r.target.toBase58(),
  recipient: r.recipient.toBase58(),
  chainId: r.chainId.toString(),
  contract: r.contract,
  tokenId: r.tokenId.toString(),
  ...(r.block === undefined ? {} : { block: r.block.toString() }),
  ...(r.settle ? { settle: true } : {}),
});

export const statementToWire = (s: BalanceStatement): StatementWire => ({
  chainId: s.chainId.toString(),
  contract: getAddress(s.contract),
  standard: s.standard,
  tokenId: s.tokenId.toString(),
  holder: getAddress(s.holder),
  quantity: s.quantity.toString(),
  blockNumber: s.blockNumber.toString(),
  blockHash: s.blockHash.toLowerCase() as Hex,
  blockTimestamp: s.blockTimestamp.toString(),
  nextBlockTimestamp: s.nextBlockTimestamp.toString(),
});

export function statementFromWire(value: unknown): BalanceStatement {
  const o = object(value, "The statement");
  return {
    chainId: decimal(o.chainId, "The statement's chain ID", U64_MAX),
    contract: evmAddress(o.contract, "The statement's contract"),
    standard: standard(o.standard, "The statement's standard"),
    tokenId: decimal(o.tokenId, "The statement's token ID"),
    holder: evmAddress(o.holder, "The statement's holder"),
    quantity: decimal(o.quantity, "The statement's quantity", U64_MAX),
    blockNumber: decimal(o.blockNumber, "The statement's block", U64_MAX),
    blockHash: hexBytes(o.blockHash, 32, "The statement's block hash"),
    blockTimestamp: decimal(o.blockTimestamp, "The statement's block time", U64_MAX),
    nextBlockTimestamp: decimal(o.nextBlockTimestamp, "The statement's next block time", U64_MAX),
  };
}

export function healthFromWire(value: unknown): AttesterHealth {
  const o = object(value, "The health answer");
  if (o.api !== ATTESTER_API) throw new Error(`Not a ${ATTESTER_API} attester.`);
  const gateway = object(o.gateway, "The health answer's gateway");
  const sources = Array.isArray(o.sources) ? o.sources : [];
  return {
    api: ATTESTER_API,
    publicKey: solanaKey(o.publicKey, "The attester's key").toBase58(),
    chainId: decimal(o.chainId, "The attester's chain ID", U64_MAX).toString(),
    gateway: { programId: solanaKey(gateway.programId, "The Gateway program").toBase58(), genesisHash: solanaKey(gateway.genesisHash, "The genesis hash").toBase58() },
    finalizedBlock: decimal(o.finalizedBlock, "The finalized block", U64_MAX).toString(),
    sources: sources.map((s, i) => {
      const e = object(s, `Source ${i}`);
      return { contract: evmAddress(e.contract, `Source ${i}'s contract`), standard: standard(e.standard, `Source ${i}'s standard`) };
    }),
    incidents: typeof o.incidents === "number" && Number.isSafeInteger(o.incidents) && o.incidents >= 0 ? o.incidents : 0,
    providersDistinct: o.providersDistinct === true,
  };
}

// --- The client ---

/** What the client checks every attester against: the Gateway's own Config, read from Solana. */
export interface GatewayExpectation {
  programId: PublicKey;
  genesisHash: Uint8Array;
  chainId: bigint;
  attesters: Uint8Array[];
  threshold: number;
}

export interface CollectRequest {
  route: PublicKey;
  recipient: PublicKey;
  source: SourceToken;
  /** Default: the lowest finalized block among the attesters, so each of them can sign about it. */
  block?: bigint;
  /** Settling (GATEWAY-SPEC §8): a statement saying nothing arrived is wanted, not refused. */
  settle?: boolean;
}

export type AttesterOutcome =
  | { url: string; ok: true; publicKey: string; digest: Hex }
  | { url: string; ok: false; reason: string; incident?: boolean };

export type CollectResult =
  | { ok: true; statement: BalanceStatement; signatures: StatementSignature[]; outcomes: AttesterOutcome[] }
  | { ok: false; reason: string; incident: boolean; outcomes: AttesterOutcome[] };

export interface CollectOptions {
  fetch?: typeof fetch;
  /** For both questions; by default each has its own limit, below. */
  timeoutMs?: number;
}

const HEALTH_TIMEOUT_MS = 20_000;
/**
 * Signing takes a search through a contract's logs by two providers, and an attester asked to slow down waits up to 15
 * seconds before it goes on. Stopping at 20 seconds lost signatures that came in 21 to 23 (devnet, 2026-12-03).
 */
const STATEMENT_TIMEOUT_MS = 90_000;

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const sameStatementSubject = (s: BalanceStatement, expected: SourceToken & { holder: Address }) =>
  s.chainId === expected.chainId &&
  getAddress(s.contract) === getAddress(expected.contract) &&
  s.standard === expected.standard &&
  s.tokenId === expected.tokenId &&
  getAddress(s.holder) === getAddress(expected.holder);

async function call(fetcher: typeof fetch, url: string, path: string, timeoutMs: number, body?: unknown): Promise<{ status: number; json: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetcher(new URL(path, url.endsWith("/") ? url : `${url}/`), {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    return { status: response.status, json: await response.json().catch(() => null) };
  } finally {
    clearTimeout(timer);
  }
}

const failure = (e: unknown) => (e instanceof Error ? (e.name === "AbortError" ? "It did not answer in time." : e.message) : String(e));

/**
 * Asks each attester at `endpoints` for the statement about one retirement, and returns the signatures a
 * `record_statement` transaction needs, or why there are not enough. Any attester reporting an incident (the
 * outflow rule) stops the claim, whatever the others signed: the spec holds every claim for that address until a
 * human resolves it.
 */
export interface ReadyAttesters {
  /** One outcome per endpoint, in the order given; set for the endpoints that are not usable. */
  outcomes: AttesterOutcome[];
  usable: { url: string; index: number; health: AttesterHealth; key: Uint8Array }[];
}

/**
 * The attesters that are up and configured for this Gateway: each serves this program and cluster, reads this chain,
 * and holds a key in the Gateway's attester set. The same key behind two URLs counts once. The app asks this before a
 * retirement, so nobody destroys an original while too few attesters could sign for its claim.
 */
export async function readyAttesters(endpoints: string[], gateway: GatewayExpectation, options: CollectOptions = {}): Promise<ReadyAttesters> {
  const fetcher = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? HEALTH_TIMEOUT_MS;
  const seen = new Map<string, string>();
  const checked = await Promise.all(
    endpoints.map(async (url, index) => {
      try {
        const { status, json } = await call(fetcher, url, "v1/health", timeoutMs);
        if (status !== 200) {
          const why = json && typeof json === "object" ? (json as { error?: unknown }).error : undefined;
          return { url, ok: false as const, reason: `Its health check answered ${status}${typeof why === "string" ? `: ${why.slice(0, 300)}` : "."}` };
        }
        const h = healthFromWire(json);
        const key = new PublicKey(h.publicKey).toBytes();
        if (h.gateway.programId !== gateway.programId.toBase58()) return { url, ok: false as const, reason: `It serves another Gateway program (${h.gateway.programId}).` };
        if (!same(new PublicKey(h.gateway.genesisHash).toBytes(), gateway.genesisHash)) return { url, ok: false as const, reason: "It serves another Solana cluster (genesis hash)." };
        if (BigInt(h.chainId) !== gateway.chainId) return { url, ok: false as const, reason: `It reads chain ${h.chainId}, not ${gateway.chainId}.` };
        if (!h.providersDistinct && gateway.chainId !== LOCAL_CHAIN_ID) return { url, ok: false as const, reason: "It reads Ethereum through one provider, so nothing it signs was confirmed by a second." };
        if (!gateway.attesters.some((a) => same(a, key))) return { url, ok: false as const, reason: `Its key ${h.publicKey} is not in the Gateway's attester set.` };
        return { url, ok: true as const, index, health: h, key };
      } catch (e) {
        return { url, ok: false as const, reason: `Unreachable or malformed: ${failure(e)}` };
      }
    }),
  );
  // One outcome per endpoint, in the order given.
  const outcomes: AttesterOutcome[] = new Array(endpoints.length);
  const usable: { url: string; index: number; health: AttesterHealth; key: Uint8Array }[] = [];
  checked.forEach((c, i) => {
    if (!c.ok) outcomes[i] = c;
    else if (seen.has(c.health.publicKey)) outcomes[i] = { url: c.url, ok: false, reason: `The same attester as ${seen.get(c.health.publicKey)}; it counts once.` };
    else {
      seen.set(c.health.publicKey, c.url);
      usable.push(c);
    }
  });
  return { outcomes, usable };
}

export async function collectStatement(endpoints: string[], gateway: GatewayExpectation, request: CollectRequest, options: CollectOptions = {}): Promise<CollectResult> {
  const fetcher = options.fetch ?? fetch;
  const holder = retirementAddressV2(
    { genesisHash: gateway.genesisHash, gatewayProgram: gateway.programId.toBytes() },
    { kind: "migrate", target: request.route.toBytes() },
    request.recipient.toBytes(),
    request.source,
  );
  const expected = { ...request.source, holder };

  // 1. Each attester must serve this Gateway, read this chain, and hold a key in the Gateway's attester set.
  const { outcomes, usable } = await readyAttesters(endpoints, gateway, options);
  const short = (n: number, what: string): CollectResult => {
    const why = [...new Set(outcomes.flatMap((o) => (o.ok ? [] : [o.reason])))];
    return { ok: false, incident: false, outcomes, reason: `${n} ${what}; the Gateway needs ${gateway.threshold}.${why.length ? ` ${why.join(" / ")}` : ""}` };
  };
  if (usable.length < gateway.threshold) {
    const result = short(usable.length, `of ${endpoints.length} attesters are reachable and configured for this Gateway`);
    for (const u of usable) outcomes[u.index] = { url: u.url, ok: false, reason: "Ready, but not asked: too few attesters are." };
    return result;
  }

  // 2. One block for all, so their statements are the same bytes.
  const block = request.block ?? usable.map((u) => BigInt(u.health.finalizedBlock)).reduce((a, b) => (b < a ? b : a));
  const wire = retirementRequestToWire({ purpose: "migrate", target: request.route, recipient: request.recipient, chainId: request.source.chainId, contract: request.source.contract, tokenId: request.source.tokenId, block, settle: request.settle });

  // 3. Ask, and check every answer: the statement is about this retirement, and the signature is the attester's own.
  const signed: { url: string; statement: BalanceStatement; digest: Hex; signature: StatementSignature }[] = [];
  let incident = false;
  await Promise.all(
    usable.map(async ({ url, index, key }) => {
      const outcome = (o: AttesterOutcome) => void (outcomes[index] = o);
      try {
        const { status, json } = await call(fetcher, url, "v1/statements", options.timeoutMs ?? STATEMENT_TIMEOUT_MS, wire);
        if (status === 422) {
          const r = object(json, "The refusal") as Partial<RefusalWire>;
          if (r.incident === true) incident = true;
          outcome({ url, ok: false, reason: String(r.refused ?? "Refused."), incident: r.incident === true || undefined });
          return;
        }
        if (status !== 200) {
          const r = json && typeof json === "object" ? (json as { error?: unknown; refused?: unknown }) : {};
          outcome({ url, ok: false, reason: `Answered ${status}: ${String(r.error ?? r.refused ?? "no reason given")}` });
          return;
        }
        const o = object(json, "The answer");
        const statement = statementFromWire(o.statement);
        if (!sameStatementSubject(statement, expected)) return void outcome({ url, ok: false, reason: "It signed a statement about another token or address." });
        if (statement.blockNumber !== block) return void outcome({ url, ok: false, reason: `It signed about block ${statement.blockNumber}, not ${block}.` });
        if (solanaKey(o.publicKey, "The attester's key").toBase58() !== new PublicKey(key).toBase58()) return void outcome({ url, ok: false, reason: "It signed with a key other than its health check's." });
        const digest = balanceStatementDigest(statement);
        const signature = hexToBytes(hexBytes(o.signature, 64, "The signature"));
        if (!ed25519.verify(signature, hexToBytes(digest), key)) return void outcome({ url, ok: false, reason: "Its signature does not verify." });
        signed.push({ url, statement, digest, signature: { publicKey: key, signature } });
        outcome({ url, ok: true, publicKey: new PublicKey(key).toBase58(), digest });
      } catch (e) {
        outcome({ url, ok: false, reason: `Unreachable or malformed: ${failure(e)}` });
      }
    }),
  );
  if (incident) return { ok: false, incident: true, outcomes, reason: "An attester found tokens moved out of this retirement address (the outflow rule). Nothing is claimed until a person resolves it." };

  // 4. Honest attesters reading one finalized block sign the same bytes. Different statements about one block mean
  //    a provider or an attester is wrong, so nothing is claimed on either: like an incident, any one attester
  //    can stop a claim, and none can make one alone.
  const digests = new Set(signed.map((s) => s.digest));
  if (digests.size > 1) {
    const answers = signed.map((s) => `${s.url}: quantity ${s.statement.quantity}, block hash ${s.statement.blockHash}`).join("; ");
    return { ok: false, incident: false, outcomes, reason: `The attesters signed different statements about block ${block} (${answers}). Nothing is claimed until that is explained.` };
  }
  if (signed.length < gateway.threshold) return short(signed.length, signed.length === 1 ? "attester signed" : "attesters signed");
  const statement = signed[0].statement;
  const signatures = signed.slice(0, MAX_SIGNATURES_PER_RECORD).map((s) => s.signature);
  const check = verifyStatement(statement, signatures, gateway.attesters, gateway.threshold);
  if (!check.ok) return { ok: false, incident: false, outcomes, reason: check.reason! };
  return { ok: true, statement, signatures, outcomes };
}
