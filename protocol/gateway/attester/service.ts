// The attester service (docs/GATEWAY-SPEC.md §4, §13): one attester's HTTP endpoint. It reads Ethereum under every
// rule of §4 (src/migration/attester.ts), signs the statement's digest with its own ed25519 key, and keeps two
// append-only logs in its data directory: every signature it gave, and every incident the outflow rule raised.
//
// It serves exactly one Gateway deployment (program ID and cluster genesis hash) and one Ethereum chain, and signs
// only about retirement addresses it derives itself, for contracts on its own reviewed list. The wire format and
// the client that collects a threshold of signatures are in src/migration/attester-api.ts.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import { PublicKey } from "@solana/web3.js";
import { bytesToHex, createPublicClient, getAddress, hexToBytes, http, type Address } from "viem";
import { outflowSearchProblem, readBalanceStatement, searchStartProblem, type AttesterClient } from "../../../src/migration/attester";
import {
  ATTESTER_API,
  decimal,
  evmAddress,
  LOCAL_CHAIN_ID,
  parseRetirementRequest,
  solanaKey,
  statementToWire,
  type AttesterHealth,
  type RefusalWire,
  type SignedStatementWire,
} from "../../../src/migration/attester-api";
import { balanceStatementDigest, retirementAddressV2, type SourceStandard } from "../../../src/migration/gateway-encoding";

export interface SourceConfig {
  contract: Address;
  standard: SourceStandard;
  /** Where the outflow search starts: the block that created the contract, or earlier (§4). The service refuses a later one. */
  fromBlock: bigint;
}

export interface AttesterConfig {
  listen: { host: string; port: number };
  /** A Solana keypair file (64 numbers, as solana-keygen writes), readable by its owner only. */
  keyFile: string;
  dataDir: string;
  ethereum: { chainId: bigint; primaryRpc: string; secondaryRpc: string };
  gateway: { programId: PublicKey; genesisHash: PublicKey };
  sources: SourceConfig[];
  /** Requests handled at once; more are answered 503. */
  maxInFlight: number;
}

const object = (value: unknown, what: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${what} must be an object.`);
  return value as Record<string, unknown>;
};
const text = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${what} must be a non-empty string.`);
  return value;
};
const rpcUrl = (value: unknown, what: string): string => {
  const url = new URL(text(value, what));
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${what} must be an http(s) URL.`);
  return url.toString();
};

/** Names one company serves endpoints under, besides its own (Grok's audit of b7f35cf). */
const SAME_COMPANY: Record<string, string> = { "alchemyapi.io": "alchemy.com", "quiknode.pro": "quicknode.com", "p2pify.com": "chainstack.com" };
/** Second-level names under a country's domain that are not anyone's own: example.co.uk is example's, not co.uk's. */
const PUBLIC_SECOND_LEVEL = new Set(["ac", "co", "com", "edu", "gov", "net", "or", "org", "ne", "go"]);

/** A host as `new URL` writes it, with an IPv4 address inside IPv6 written as itself: [::ffff:7f00:1] is 127.0.0.1. */
function plainHost(url: string): string {
  const host = new URL(url).hostname.replace(/\.+$/, "");
  const embedded = /^\[::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(host);
  if (!embedded) return host;
  const [hi, lo] = [parseInt(embedded[1], 16), parseInt(embedded[2], 16)];
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

/** Whether a plain host reaches this machine: its names, 127/8, 0.0.0.0, ::1 and ::. */
const isThisMachine = (host: string) =>
  host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host) || host === "0.0.0.0" || host === "[::1]" || host === "[::]";

/**
 * Whose provider an RPC URL is: its registrable name, without the endpoint's own part, so two endpoints of one company count
 * as one, and so does every way of writing this machine. Trailing dots and ports do not make another provider. A company's
 * other names are folded in where they are known (SAME_COMPANY); two companies that resell one upstream, or a name this does
 * not know, stay the operator's to know.
 */
export function providerOf(url: string): string {
  const host = plainHost(url);
  if (isThisMachine(host)) return "this machine";
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return host;
  const labels = host.split(".");
  const keep = labels.length > 2 && labels.at(-1)!.length === 2 && PUBLIC_SECOND_LEVEL.has(labels.at(-2)!) ? 3 : 2;
  const name = labels.slice(-keep).join(".");
  return SAME_COMPANY[name] ?? name;
}

/** Reads a config file's JSON, refusing anything malformed or missing. Numbers that can exceed 2^53 are strings. */
export function parseConfig(json: unknown): AttesterConfig {
  const o = object(json, "The config");
  const listen = object(o.listen, "listen");
  const ethereum = object(o.ethereum, "ethereum");
  const gateway = object(o.gateway, "gateway");
  if (!Array.isArray(o.sources) || o.sources.length === 0) throw new Error("sources must list at least one reviewed contract.");
  const sources = o.sources.map((s, i) => {
    const e = object(s, `sources[${i}]`);
    if (e.standard !== "ERC-721" && e.standard !== "ERC-1155") throw new Error(`sources[${i}].standard must be ERC-721 or ERC-1155.`);
    return { contract: evmAddress(e.contract, `sources[${i}].contract`), standard: e.standard as SourceStandard, fromBlock: e.fromBlock === undefined ? 0n : decimal(e.fromBlock, `sources[${i}].fromBlock`) };
  });
  if (new Set(sources.map((s) => s.contract)).size !== sources.length) throw new Error("sources lists a contract twice.");
  const port = listen.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error("listen.port must be a port number (0 for any free port).");
  const maxInFlight = o.maxInFlight ?? 16;
  if (typeof maxInFlight !== "number" || !Number.isInteger(maxInFlight) || maxInFlight < 1) throw new Error("maxInFlight must be a positive integer.");
  return {
    listen: { host: text(listen.host, "listen.host"), port },
    keyFile: text(o.keyFile, "keyFile"),
    dataDir: text(o.dataDir, "dataDir"),
    ethereum: { chainId: decimal(ethereum.chainId, "ethereum.chainId"), primaryRpc: rpcUrl(ethereum.primaryRpc, "ethereum.primaryRpc"), secondaryRpc: rpcUrl(ethereum.secondaryRpc, "ethereum.secondaryRpc") },
    gateway: { programId: solanaKey(gateway.programId, "gateway.programId"), genesisHash: solanaKey(gateway.genesisHash, "gateway.genesisHash") },
    sources,
    maxInFlight,
  };
}

// --- The key ---

/** Signs a 32-byte digest. A file key today; a KMS or HSM key implements the same shape (§9's mitigations). */
export interface Signer {
  publicKey: Uint8Array;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

/** Loads a Solana keypair file. Refuses a file others can read, and one whose two halves do not match. */
export function keyFileSigner(path: string): Signer {
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) throw new Error(`The key file ${path} can be read by others (mode ${mode.toString(8)}); run chmod 600 on it.`);
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(raw) || raw.length !== 64 || !raw.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) throw new Error(`The key file ${path} is not a Solana keypair (64 numbers).`);
  const seed = Uint8Array.from(raw.slice(0, 32) as number[]);
  const publicKey = ed25519.getPublicKey(seed);
  if (!publicKey.every((b, i) => b === raw[32 + i])) throw new Error(`The key file ${path} is damaged: its public half does not match its secret half.`);
  return { publicKey, sign: async (message) => ed25519.sign(message, seed) };
}

/** Writes a new key in the Solana keypair format, owner-readable only, never over an existing file. Returns its public key. */
export function writeKeyFile(path: string, seed: Uint8Array = ed25519.utils.randomPrivateKey()): PublicKey {
  const publicKey = ed25519.getPublicKey(seed);
  writeFileSync(path, JSON.stringify([...seed, ...publicKey]), { mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
  return new PublicKey(publicKey);
}

// --- The logs ---

interface Incident {
  holder: Address;
  contract: Address;
  tokenId: string;
  recordedAt: string;
  reason: string;
}

function readLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as T);
}

const append = (path: string, entry: unknown) => appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });

// --- The service ---

export interface StartOptions {
  signer?: Signer;
  /** Replaces the two Ethereum providers (tests). */
  clients?: { primary: AttesterClient & { getChainId(): Promise<number> }; secondary: AttesterClient & { getChainId(): Promise<number> } };
  /** How long a look at what the providers can do stands (tests); default five minutes. */
  lookStandsMs?: number;
  /** One line per request; default the console. */
  log?: (line: string) => void;
}

export interface RunningAttester {
  url: string;
  publicKey: PublicKey;
  close(): Promise<void>;
}

class Refusal extends Error {
  constructor(
    message: string,
    readonly status = 422,
    readonly incident = false,
  ) {
    super(message);
  }
}

const MAX_BODY = 4096;
/** How long a client may take to send a request. A statement's own work, which can take a minute, comes after. */
const REQUEST_TIMEOUT_MS = 10_000;
/** How long a look at what the providers can do stands, and a failed one. */
const LOOK_STANDS_MS = 300_000;
const FAILED_LOOK_STANDS_MS = 15_000;

/** Reads a JSON body of at most MAX_BODY bytes. A larger one is read to its end and dropped, so the client gets a 413. */
function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > MAX_BODY) return reject(new Refusal(`The request is larger than ${MAX_BODY} bytes.`, 413));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Refusal("The request is not JSON.", 400));
      }
    });
    req.on("error", () => reject(new Refusal("The request was not finished.", 408)));
  });
}

/** The path a request asks for, or null when its target is not an address at all: `new URL` throws on `GET //`. */
function pathOf(target: string | undefined): string | null {
  try {
    return new URL(target ?? "/", "http://attester").pathname;
  } catch {
    return null;
  }
}

/** A provider error can carry its URL, and an RPC URL often carries an API key: only the error's kind is kept. */
const redact = (e: unknown) => (e instanceof Error ? ((e as { shortMessage?: string }).shortMessage ?? e.name) : "unknown error");

export async function startAttester(config: AttesterConfig, options: StartOptions = {}): Promise<RunningAttester> {
  const log = options.log ?? ((line: string) => console.log(line));
  // Two URLs of one provider are one provider: its mistake, or its lie, would be confirmed by itself (§4; Grok's audits of
  // 7deeb9a and b7f35cf). One is allowed only for a local test chain on this machine.
  const provider = providerOf(config.ethereum.primaryRpc);
  const providersDistinct = provider !== providerOf(config.ethereum.secondaryRpc);
  if (!providersDistinct && !(provider === "this machine" && config.ethereum.chainId === LOCAL_CHAIN_ID)) {
    throw new Error(`Both Ethereum providers are ${provider}. An attester needs two independent ones${provider === "this machine" ? " (one node on this machine is allowed only for the local chain, 31337)" : ""}.`);
  }
  const signer = options.signer ?? keyFileSigner(config.keyFile);
  const publicKey = new PublicKey(signer.publicKey);
  const primary = options.clients?.primary ?? createPublicClient({ transport: http(config.ethereum.primaryRpc, { timeout: 15_000 }) });
  const secondary = options.clients?.secondary ?? createPublicClient({ transport: http(config.ethereum.secondaryRpc, { timeout: 15_000 }) });

  // Both providers must read the configured chain, or every statement would be about another chain.
  const chains = await Promise.all([primary.getChainId(), secondary.getChainId()]);
  for (const [i, id] of chains.entries()) {
    if (BigInt(id) !== config.ethereum.chainId) throw new Error(`The ${i ? "secondary" : "primary"} Ethereum provider reads chain ${id}, not ${config.ethereum.chainId}.`);
  }

  // Each source's search for outflows starts at its contract's creation or earlier, by both providers' account.
  const late = await Promise.all(
    config.sources.flatMap((s) => [["primary", primary] as const, ["secondary", secondary] as const].map(async ([which, client]) => {
      const problem = await searchStartProblem(client, s.contract, s.fromBlock);
      return problem && `The ${which} Ethereum provider ${problem}.`;
    })),
  );
  const tooLate = late.filter(Boolean);
  if (tooLate.length) throw new Error(tooLate.join(" "));

  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const incidentsFile = join(config.dataDir, "incidents.jsonl");
  const signaturesFile = join(config.dataDir, "signatures.jsonl");
  const incidents = new Map(readLines<Incident>(incidentsFile).map((i) => [getAddress(i.holder), i]));
  const sources = new Map(config.sources.map((s) => [s.contract, s]));
  const destination = { genesisHash: config.gateway.genesisHash.toBytes(), gatewayProgram: config.gateway.programId.toBytes() };

  /** Why nothing could be signed now, or null: each provider must make the search every statement needs (§4), for every source. */
  async function cannotSign(): Promise<string | null> {
    const checks = config.sources.flatMap((s) => [["primary", primary] as const, ["secondary", secondary] as const].map(([which, client]) => ({ s, which, client })));
    const problems = await Promise.all(checks.map(({ s, client }) => outflowSearchProblem(client, { chainId: config.ethereum.chainId, ...s }, s.fromBlock)));
    const failed = problems.flatMap((problem, i) => (problem ? [`The ${checks[i].which} Ethereum provider ${problem}`] : []));
    return failed.length ? `${failed.join(". ")}. Nothing can be signed without that.` : null;
  }
  // The app asks for health before every retirement, so it must say whether a claim could be signed. One look serves everyone
  // who asks while it stands.
  const atStart = await cannotSign();
  if (atStart) throw new Error(atStart);
  const standsMs = options.lookStandsMs ?? LOOK_STANDS_MS;
  let look = { until: Date.now() + standsMs, answer: Promise.resolve(atStart) };
  async function requireAble() {
    if (Date.now() >= look.until) {
      const next = { until: Infinity, answer: cannotSign() };
      look = next;
      void next.answer.then((why) => (next.until = Date.now() + (why ? Math.min(standsMs, FAILED_LOOK_STANDS_MS) : standsMs)));
    }
    const why = await look.answer;
    if (why) throw new Refusal(why, 503);
  }

  async function health(): Promise<AttesterHealth> {
    const finalized = await primary.getBlock({ blockTag: "finalized" });
    return {
      api: ATTESTER_API,
      publicKey: publicKey.toBase58(),
      chainId: config.ethereum.chainId.toString(),
      gateway: { programId: config.gateway.programId.toBase58(), genesisHash: config.gateway.genesisHash.toBase58() },
      finalizedBlock: finalized.number!.toString(),
      sources: config.sources.map(({ contract, standard }) => ({ contract, standard })),
      incidents: incidents.size,
      providersDistinct,
    };
  }

  async function statement(body: unknown): Promise<SignedStatementWire> {
    let request;
    try {
      request = parseRetirementRequest(body);
    } catch (e) {
      throw new Refusal(e instanceof Error ? e.message : "Malformed request.", 400);
    }
    if (request.chainId !== config.ethereum.chainId) throw new Refusal(`This attester reads chain ${config.ethereum.chainId}, not ${request.chainId}.`);
    const source = sources.get(request.contract);
    if (!source) throw new Refusal(`${request.contract} is not on this attester's reviewed list.`);
    const token = { chainId: request.chainId, contract: source.contract, standard: source.standard, tokenId: request.tokenId };
    // The holder is derived here, for this attester's own Gateway, never taken from the request.
    const holder = retirementAddressV2(destination, { kind: "migrate", target: request.target.toBytes() }, request.recipient.toBytes(), token);
    const known = incidents.get(holder);
    if (known) throw new Refusal(`An incident is recorded for ${holder} (${known.recordedAt}): ${known.reason}`, 422, true);

    const result = await readBalanceStatement(primary, secondary, { source: token, holder, block: request.block, outflowFrom: source.fromBlock });
    if (!result.ok) {
      if (result.incident) {
        const incident: Incident = { holder, contract: source.contract, tokenId: request.tokenId.toString(), recordedAt: new Date().toISOString(), reason: result.reason };
        append(incidentsFile, incident);
        incidents.set(holder, incident);
        log(JSON.stringify({ incident: holder, contract: source.contract, tokenId: incident.tokenId }));
      }
      throw new Refusal(result.reason, 422, result.incident === true);
    }
    const s = result.statement;
    // A migration statement saying nothing arrived cannot be claimed on; most often the transfer is not final yet.
    if (s.quantity === 0n && !request.settle) throw new Refusal(`Nothing has arrived at ${holder} as of block ${s.blockNumber}. If it was just sent, wait until that block is final.`);

    const digest = balanceStatementDigest(s);
    const signature = bytesToHex(await signer.sign(hexToBytes(digest)));
    const wire = statementToWire(s);
    append(signaturesFile, { signedAt: new Date().toISOString(), digest, purpose: request.purpose, target: request.target.toBase58(), recipient: request.recipient.toBase58(), statement: wire, signature });
    return { statement: wire, digest, publicKey: publicKey.toBase58(), signature };
  }

  let inFlight = 0;
  /** Runs what reads the providers, `maxInFlight` at once. A request counts only once it has arrived: waiting for one costs nothing. */
  async function working<T>(work: () => Promise<T>): Promise<T> {
    if (inFlight >= config.maxInFlight) throw new Refusal("Busy; try again shortly.", 503);
    inFlight++;
    try {
      return await work();
    } finally {
      inFlight--;
    }
  }

  const server = createServer({ requestTimeout: REQUEST_TIMEOUT_MS, headersTimeout: REQUEST_TIMEOUT_MS, connectionsCheckingInterval: 2_000 }, (req, res) => {
    // Nothing a stranger sends may end the process, and Node ends it on a rejection nobody handles.
    handle(req, res).catch((e) => {
      log(JSON.stringify({ error: redact(e) }));
      res.destroy();
    });
  });

  function send(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, {
      "content-type": "application/json",
      // Statements are public facts, and the app asks attesters from the browser.
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type",
      "cache-control": "no-store",
    });
    res.end(status === 204 ? undefined : JSON.stringify(body));
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const started = Date.now();
    const path = pathOf(req.url);
    let status = 500;
    try {
      if (req.method === "OPTIONS") send(res, (status = 204), null);
      else if (req.method === "GET" && path === "/v1/health") {
        await requireAble(); // one look for everyone who waits here, so waiting takes no place from a statement
        send(res, (status = 200), await working(health));
      }
      else if (req.method === "GET" && path === "/v1/incidents") send(res, (status = 200), { incidents: [...incidents.values()] });
      else if (req.method === "POST" && path === "/v1/statements") {
        const body = await readBody(req);
        send(res, (status = 200), await working(() => statement(body)));
      } else send(res, (status = 404), { error: "Not found. GET /v1/health, GET /v1/incidents, POST /v1/statements." });
    } catch (e) {
      if (e instanceof Refusal) {
        status = e.status;
        send(res, status, status === 422 ? ({ refused: e.message, ...(e.incident ? { incident: true } : {}) } satisfies RefusalWire) : { error: e.message });
      } else {
        // Most often a provider failing. Its message may hold an RPC URL with a key in it, so it is not echoed.
        status = 502;
        send(res, status, { error: "An Ethereum provider failed; try again later." });
        log(JSON.stringify({ error: redact(e) }));
      }
    } finally {
      log(JSON.stringify({ method: req.method, path: path?.slice(0, 200), status, ms: Date.now() - started }));
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.listen.port, config.listen.host, () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  const host = config.listen.host.includes(":") ? `[${config.listen.host}]` : config.listen.host;
  return {
    url: `http://${host}:${port}`,
    publicKey,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** Reads and checks a config file; relative paths in it are resolved against the file's directory. */
export function loadConfig(path: string): AttesterConfig {
  const config = parseConfig(JSON.parse(readFileSync(path, "utf8")));
  const base = join(path, "..");
  const resolve = (p: string) => (p.startsWith("/") ? p : join(base, p));
  return { ...config, keyFile: resolve(config.keyFile), dataDir: resolve(config.dataDir) };
}
