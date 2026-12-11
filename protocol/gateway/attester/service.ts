// The attester service (docs/GATEWAY-SPEC.md §4, §13): one attester's HTTP endpoint. It reads Ethereum under every
// rule of §4 (src/migration/attester.ts), signs the statement's digest with its own ed25519 key, and keeps two
// append-only logs in its data directory: every signature it gave, and every incident the outflow rule raised.
//
// It serves exactly one Gateway deployment (program ID and cluster genesis hash) and one Ethereum chain, and signs
// only about retirement addresses it derives itself, for contracts on its own reviewed list. The wire format and
// the client that collects a threshold of signatures are in src/migration/attester-api.ts.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { lookup } from "node:dns/promises";
import { isIP, type AddressInfo, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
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

/** Names that reach this machine wherever they are used: localhost and its forms, and the names Debian and Ubuntu give ::1. */
const THIS_MACHINE_NAMES = new Set(["localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback"]);
const bare = (host: string) => host.replace(/^\[|\]$/g, "");

/** An IPv6 address's eight groups, or null when it is not one. */
function ipv6Groups(address: string): number[] | null {
  if (isIP(address) !== 6) return null;
  let a = address.toLowerCase();
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (v4) {
    const [w, x, y, z] = v4.slice(1).map(Number);
    a = `${a.slice(0, v4.index)}${((w << 8) | x).toString(16)}:${((y << 8) | z).toString(16)}`;
  }
  const [head, tail] = a.includes("::") ? a.split("::") : [a, undefined];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = [...h, ...Array<string>(tail === undefined ? 0 : 8 - h.length - t.length).fill("0"), ...t].map((g) => parseInt(g, 16));
  return groups.length === 8 ? groups : null;
}

/**
 * One way of writing an IP address, without brackets or a zone: IPv4 as itself, also inside IPv6 (::ffff:a.b.c.d, and the old
 * ::a.b.c.d), and IPv6 as its eight groups. Null when it is not an address.
 */
function canonicalAddress(address: string): string | null {
  const plain = bare(address).replace(/%.*$/, "");
  if (isIP(plain) === 4) return plain;
  const g = ipv6Groups(plain);
  if (!g) return null;
  const inside = g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || (g[5] === 0 && (g[6] !== 0 || g[7] > 1)));
  return inside ? [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join(".") : g.map((x) => x.toString(16)).join(":");
}

/** Every address this machine's network interfaces have now, loopback, LAN, VPN and global ones alike. */
export type MachineAddresses = () => string[];
const systemAddresses: MachineAddresses = () => Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((i) => i.address));

/**
 * Whether an IP address reaches this machine: 127/8, 0.0.0.0, ::1, ::, those inside IPv6, and every address on one of its own
 * network interfaces (`here`), so its LAN or public address and 127.0.0.1 are one node (Grok's re-check of 40b1226).
 */
export function isThisMachineAddress(address: string, here: readonly string[] = systemAddresses()): boolean {
  const a = canonicalAddress(address);
  if (a === null) return false;
  if (a.startsWith("127.") || a === "0.0.0.0" || a === "0:0:0:0:0:0:0:0" || a === "0:0:0:0:0:0:0:1") return true;
  return here.some((h) => canonicalAddress(h) === a);
}

/** Whether a plain host reaches this machine by its name or its address alone: 127. counts only in an address (Grok's audit of 3a15c10). */
const isThisMachine = (host: string, here: readonly string[]) => THIS_MACHINE_NAMES.has(host) || host.endsWith(".localhost") || isThisMachineAddress(host, here);

/**
 * Whose provider an RPC URL is: its registrable name, without the endpoint's own part, so two endpoints of one company count
 * as one, and so does every way of writing this machine. Trailing dots and ports do not make another provider. A company's
 * other names are folded in where they are known (SAME_COMPANY); two companies that resell one upstream, or a name this does
 * not know, stay the operator's to know.
 */
export function providerOf(url: string, here: readonly string[] = systemAddresses()): string {
  const host = plainHost(url);
  if (isThisMachine(host, here)) return "this machine";
  if (isIP(bare(host))) return host;
  const labels = host.split(".");
  const keep = labels.length > 2 && labels.at(-1)!.length === 2 && PUBLIC_SECOND_LEVEL.has(labels.at(-2)!) ? 3 : 2;
  const name = labels.slice(-keep).join(".");
  return SAME_COMPANY[name] ?? name;
}

/** Every address a name resolves to here, by the system's resolver, as the HTTP client will resolve it. */
export type ResolveHost = (host: string) => Promise<string[]>;
const systemResolve: ResolveHost = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/**
 * `providerOf`, with the name looked up: a name any of whose addresses is this machine is this machine, whatever it is called
 * (localtest.me, lvh.me, 127.0.0.1.nip.io; Grok's audit of 3a15c10). Two companies can share an address, behind one CDN, so a
 * shared address does not make one provider; this machine's is the one that does.
 */
export async function resolvedProviderOf(url: string, resolve: ResolveHost = systemResolve, here: readonly string[] = systemAddresses()): Promise<string> {
  const provider = providerOf(url, here);
  const host = plainHost(url);
  if (provider === "this machine" || isIP(bare(host))) return provider;
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    throw new Error(`${host} does not resolve here, so whose provider it is cannot be told.`);
  }
  return addresses.some((a) => isThisMachineAddress(a, here)) ? "this machine" : provider;
}

/**
 * Whether the two Ethereum providers are two, and why they cannot serve this chain when they are not: their mistake, or their
 * lie, would be confirmed by itself (§4; Grok's audits of 7deeb9a, b7f35cf and 3a15c10, and its re-check of 40b1226). One is
 * allowed only for a local test chain on this machine. `thisMachine` says, for each, whether it is on this machine.
 */
export async function providersProblem(
  ethereum: AttesterConfig["ethereum"],
  resolve: ResolveHost = systemResolve,
  addresses: MachineAddresses = systemAddresses,
): Promise<{ distinct: boolean; thisMachine: [boolean, boolean]; problem: string | null }> {
  const here = addresses();
  const [a, b] = await Promise.all([resolvedProviderOf(ethereum.primaryRpc, resolve, here), resolvedProviderOf(ethereum.secondaryRpc, resolve, here)]);
  const distinct = a !== b;
  const thisMachine: [boolean, boolean] = [a === "this machine", b === "this machine"];
  if (distinct || (a === "this machine" && ethereum.chainId === LOCAL_CHAIN_ID)) return { distinct, thisMachine, problem: null };
  return { distinct, thisMachine, problem: `Both Ethereum providers are ${a}. An attester needs two independent ones${a === "this machine" ? " (one node on this machine is allowed only for the local chain, 31337)" : ""}.` };
}

/** The most a provider's answer may hold, as viem's own limit; the fetch holds no more than this of one. */
export const MAX_PROVIDER_ANSWER = 10_485_760;

/**
 * A `fetch` for one provider's reads that takes an answer only over a connection whose far end is on this machine exactly when
 * the provider was at the start (`thisMachine`). The HTTP client looks a name up again for each connection, apart from the look
 * that judged it, so a name that came to answer with this machine's address, or this machine's name that came to answer with
 * another's, would make one provider of two until the next look (Grok's re-check of 40b1226). The address checked is the one the
 * connection reached, so the check holds for an address in the URL too, and for a connection kept open between requests.
 *
 * Whatever the provider sends, the fetch settles once, and nothing it sends can throw outside it (Grok's re-check of 214be56):
 * a status outside 200 to 599, an upgrade, a connection closed or aborted before the answer's end, and an answer larger than
 * MAX_PROVIDER_ANSWER are refused, the last as soon as it is known; a header value a `Headers` cannot carry is left out. What is
 * held of an answer is its bytes, in one buffer, never more than MAX_PROVIDER_ANSWER (Grok's re-check of 8f09561).
 */
export function providerFetch(which: "primary" | "secondary", thisMachine: boolean, addresses: MachineAddresses = systemAddresses): typeof fetch {
  const wrong = (socket: Socket | null) => {
    const far = socket?.remoteAddress;
    if (far === undefined) return `The ${which} Ethereum provider's connection has no far end to check. Nothing is read from it.`;
    if (isThisMachineAddress(far, addresses()) === thisMachine) return null;
    return `The ${which} Ethereum provider's connection reached ${far}, which is ${thisMachine ? "not " : ""}this machine; when the service started it was ${thisMachine ? "" : "not "}this machine. Nothing is read from it.`;
  };
  const tooLarge = `The ${which} Ethereum provider's answer is larger than ${MAX_PROVIDER_ANSWER} bytes. Nothing is read from it.`;
  return (input, init = {}) =>
    new Promise<Response>((resolve, reject) => {
      if (init.body != null && typeof init.body !== "string") return reject(new Error("A provider's request body must be text."));
      const signal = init.signal ?? undefined;
      const aborted = () => Object.assign(new Error(`The request to the ${which} Ethereum provider was aborted.`), { name: "AbortError" });
      if (signal?.aborted) return reject(aborted());
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const send = url.protocol === "https:" ? httpsRequest : httpRequest;
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((value, name) => (headers[name] = value));

      let settled = false;
      const onAbort = () => fail(aborted());
      const finish = () => {
        settled = true;
        signal?.removeEventListener("abort", onAbort);
      };
      function fail(error: Error) {
        if (settled) return;
        finish();
        reject(error);
        req.destroy();
      }

      const req = send(url, { method: init.method ?? "GET", headers }, (res) => {
        const why = wrong(res.socket);
        const status = res.statusCode ?? 0;
        const length = Number(res.headers["content-length"]);
        const refusal =
          why ??
          (status < 200 || status > 599 ? `The ${which} Ethereum provider answered with status ${status}. Nothing is read from it.` : null) ??
          (length > MAX_PROVIDER_ANSWER ? tooLarge : null);
        if (refusal) {
          res.destroy();
          return fail(new Error(refusal));
        }
        // Each piece is copied into one buffer and let go: kept as pieces, an answer sent a byte at a time held some 200 bytes of
        // objects per byte, far past the cap (Grok's re-check of 8f09561). The buffer grows with the bytes that came, never ahead
        // of them: sized by the length an answer gives, one that gives 10 MiB and sends a byte held 10 MiB (re-check of f8ed9e8).
        // It starts at 64 KiB (less if the answer gives less), doubles up to the cap, and never passes the length the answer gives.
        let held = Buffer.alloc(0);
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          if (settled) return;
          const need = size + chunk.length;
          if (need > MAX_PROVIDER_ANSWER) {
            held = Buffer.alloc(0);
            res.destroy();
            return fail(new Error(tooLarge));
          }
          if (need > held.length) {
            const room = Math.min(Math.max(held.length * 2, need, 65_536), MAX_PROVIDER_ANSWER);
            const grown = Buffer.alloc(length >= need ? Math.min(room, length) : room);
            held.copy(grown, 0, 0, size);
            held = grown;
          }
          chunk.copy(held, size);
          size += chunk.length;
        });
        res.on("error", (e) => fail(e));
        res.on("close", () => fail(new Error(`The ${which} Ethereum provider's answer was cut off.`)));
        res.on("end", () => {
          if (settled) return;
          try {
            const answer = new Headers();
            for (const [name, value] of Object.entries(res.headers)) {
              for (const one of [value ?? []].flat()) {
                try {
                  answer.append(name, one);
                } catch {
                  // a value a Headers cannot carry is left out; viem reads only the content type
                }
              }
            }
            const response = new Response([204, 205, 304].includes(status) ? null : held.subarray(0, size), { status, headers: answer });
            finish();
            resolve(response);
          } catch (e) {
            fail(e instanceof Error ? e : new Error(`The ${which} Ethereum provider's answer could not be read.`));
          }
        });
      });
      // Checked as soon as the connection is made, so nothing is sent to the wrong end either; the answer is checked again.
      req.on("socket", (socket) => {
        const check = () => {
          const why = wrong(socket);
          if (why) fail(new Error(why));
        };
        if (socket.connecting) socket.once("connect", check);
        else check();
      });
      // A 101 comes as an upgrade, not an answer; with no listener Node would close the connection and say nothing.
      req.on("upgrade", (res, socket) => {
        socket.destroy();
        fail(new Error(`The ${which} Ethereum provider answered with status ${res.statusCode}. Nothing is read from it.`));
      });
      req.on("error", (e) => fail(e));
      req.on("close", () => fail(new Error(`The ${which} Ethereum provider's connection closed before its answer was read.`)));
      signal?.addEventListener("abort", onAbort, { once: true });
      req.end(init.body ?? undefined);
    });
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
  /** Replaces the system's resolver for the providers' names (tests). */
  resolve?: ResolveHost;
  /** Replaces the list of this machine's own addresses (tests). */
  addresses?: MachineAddresses;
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
  // Two URLs of one provider are one provider, by name or by this machine's address.
  const resolve = options.resolve ?? systemResolve;
  const addresses = options.addresses ?? systemAddresses;
  const providers = await providersProblem(config.ethereum, resolve, addresses);
  if (providers.problem) throw new Error(providers.problem);
  let providersDistinct = providers.distinct;
  // Whether each is on this machine is settled here, for as long as the service runs: every connection is held to it.
  const [primaryHere, secondaryHere] = providers.thisMachine;
  const signer = options.signer ?? keyFileSigner(config.keyFile);
  const publicKey = new PublicKey(signer.publicKey);
  const reader = (url: string, which: "primary" | "secondary", here: boolean) =>
    createPublicClient({ transport: http(url, { timeout: 15_000, fetchFn: providerFetch(which, here, addresses) }) });
  const primary = options.clients?.primary ?? reader(config.ethereum.primaryRpc, "primary", primaryHere);
  const secondary = options.clients?.secondary ?? reader(config.ethereum.secondaryRpc, "secondary", secondaryHere);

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
    // The names again, at every look: one that has come to resolve to this machine since the start makes one provider of two.
    try {
      const now = await providersProblem(config.ethereum, resolve, addresses);
      providersDistinct = now.distinct;
      if (now.problem) return `${now.problem} Nothing can be signed.`;
      // Every connection is held to where each led at the start, so one that has moved could not be read: say why.
      const moved = (["primary", "secondary"] as const).flatMap((which, i) =>
        now.thisMachine[i] === providers.thisMachine[i] ? [] : [`the ${which} Ethereum provider's name now leads ${now.thisMachine[i] ? "to" : "away from"} this machine`],
      );
      if (moved.length) return `Since the service started, ${moved.join(", and ")}. Restart it to judge the providers again. Nothing can be signed.`;
    } catch (e) {
      return `${e instanceof Error ? e.message : "A provider's name does not resolve."} Nothing can be signed.`;
    }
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
        await requireAble(); // what health says cannot be signed is not signed either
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
