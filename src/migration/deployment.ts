// A migration deployment, as the app and the attesters' clients see it: the Ethereum chain, the Solana cluster, the
// Gateway program and its attesters, and each route with the successor metadata its creator approved. Written by
// the scripts that set a deployment up (protocol/gateway/deploy/), read here strictly. Everything in it is public.
// Browser-safe; no network access.
import { PublicKey } from "@solana/web3.js";
import { getAddress, isAddress, type Address } from "viem";
import { merkleProof, metadataLeafHash, type SourceStandard, type SourceToken } from "./gateway-encoding";

export interface DeploymentPiece {
  /** Decimal. */
  tokenId: string;
  name: string;
  uri: string;
  /** sha256 of the metadata JSON at `uri`, 64 hex characters. */
  contentSha256: string;
}

export interface DeploymentRoute {
  route: string;
  collection: string;
  /** The collection's name, as shown. */
  name: string;
  contract: Address;
  standard: SourceStandard;
  /** Each approved metadata set, by its index on chain. */
  sets: { index: number; pieces: DeploymentPiece[] }[];
}

export interface MigrationDeployment {
  version: 1;
  /** "Local chains", "Sepolia to Solana devnet". */
  label: string;
  ethereum: {
    /** Decimal. */
    chainId: string;
    name: string;
    /** Read-only providers for the app; the attesters keep their own. */
    rpcUrls: string[];
    /** Block explorer base URL, or null on a local chain. */
    explorer: string | null;
    /** About how long a block takes to become final, for the page to say. */
    finalityMinutes: number;
    /** The retirement router (GATEWAY-SPEC §3): every retirement goes through it, with a deadline. */
    retirementRouter: Address;
    /**
     * How long after it is prepared a retirement may still reach the chain; the router refuses it after that. Must
     * be shorter than the Gateway's claim window, or a "nothing arrived" settlement would not be final.
     */
    retireDeadlineSeconds: number;
  };
  solana: { cluster: "localnet" | "devnet" | "mainnet"; genesisHash: string };
  gateway: { programId: string; attesters: string[]; threshold: number };
  attesterUrls: string[];
  routes: DeploymentRoute[];
  /** Test contracts anyone may mint from, so a tester has something to migrate. Test networks only. */
  testMint: { contract: Address; standard: SourceStandard }[];
}

const fail = (what: string): never => {
  throw new Error(`The migration deployment is malformed: ${what}.`);
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, what: string): string => (typeof v === "string" && v.length > 0 ? v : fail(`${what} is not a string`));
const decimal = (v: unknown, what: string): string => (typeof v === "string" && /^(0|[1-9]\d*)$/.test(v) ? v : fail(`${what} is not a decimal string`));
const solanaKey = (v: unknown, what: string): string => {
  const s = str(v, what);
  try {
    if (new PublicKey(s).toBase58() === s) return s;
  } catch {
    // reported below
  }
  return fail(`${what} is not a Solana address`);
};
const ethAddress = (v: unknown, what: string): Address => (typeof v === "string" && isAddress(v, { strict: false }) ? getAddress(v) : fail(`${what} is not an Ethereum address`));
const standard = (v: unknown, what: string): SourceStandard => (v === "ERC-721" || v === "ERC-1155" ? v : fail(`${what} is not ERC-721 or ERC-1155`));
const list = (v: unknown, what: string): unknown[] => (Array.isArray(v) ? v : fail(`${what} is not a list`));

function parsePiece(v: unknown, what: string): DeploymentPiece {
  if (!isObject(v)) return fail(`${what} is not an object`);
  const contentSha256 = str(v.contentSha256, `${what}.contentSha256`);
  if (!/^[0-9a-f]{64}$/.test(contentSha256)) fail(`${what}.contentSha256 is not 64 lowercase hex characters`);
  return { tokenId: decimal(v.tokenId, `${what}.tokenId`), name: str(v.name, `${what}.name`), uri: str(v.uri, `${what}.uri`), contentSha256 };
}

function parseRoute(v: unknown, what: string): DeploymentRoute {
  if (!isObject(v)) return fail(`${what} is not an object`);
  return {
    route: solanaKey(v.route, `${what}.route`),
    collection: solanaKey(v.collection, `${what}.collection`),
    name: str(v.name, `${what}.name`),
    contract: ethAddress(v.contract, `${what}.contract`),
    standard: standard(v.standard, `${what}.standard`),
    sets: list(v.sets, `${what}.sets`).map((s, i) => {
      if (!isObject(s) || !Number.isInteger(s.index) || (s.index as number) < 0) return fail(`${what}.sets[${i}] has no index`);
      return { index: s.index as number, pieces: list(s.pieces, `${what}.sets[${i}].pieces`).map((p, j) => parsePiece(p, `${what}.sets[${i}].pieces[${j}]`)) };
    }),
  };
}

export function parseDeployment(raw: unknown): MigrationDeployment {
  if (!isObject(raw) || raw.version !== 1) return fail("it is not version 1");
  const eth = isObject(raw.ethereum) ? raw.ethereum : fail("ethereum is missing");
  const sol = isObject(raw.solana) ? raw.solana : fail("solana is missing");
  const gw = isObject(raw.gateway) ? raw.gateway : fail("gateway is missing");
  const cluster = sol.cluster === "localnet" || sol.cluster === "devnet" || sol.cluster === "mainnet" ? sol.cluster : fail("solana.cluster is not localnet, devnet or mainnet");
  const attesters = list(gw.attesters, "gateway.attesters").map((a, i) => solanaKey(a, `gateway.attesters[${i}]`));
  const threshold = Number.isInteger(gw.threshold) && (gw.threshold as number) >= 1 && (gw.threshold as number) <= attesters.length ? (gw.threshold as number) : fail("gateway.threshold");
  const finality = typeof eth.finalityMinutes === "number" && eth.finalityMinutes >= 0 ? eth.finalityMinutes : fail("ethereum.finalityMinutes");
  const deadline = Number.isInteger(eth.retireDeadlineSeconds) && (eth.retireDeadlineSeconds as number) > 0 ? (eth.retireDeadlineSeconds as number) : fail("ethereum.retireDeadlineSeconds is not a positive whole number");
  return {
    version: 1,
    label: str(raw.label, "label"),
    ethereum: {
      chainId: decimal(eth.chainId, "ethereum.chainId"),
      name: str(eth.name, "ethereum.name"),
      rpcUrls: list(eth.rpcUrls, "ethereum.rpcUrls").map((u, i) => str(u, `ethereum.rpcUrls[${i}]`)),
      explorer: eth.explorer === null ? null : str(eth.explorer, "ethereum.explorer"),
      finalityMinutes: finality,
      retirementRouter: ethAddress(eth.retirementRouter, "ethereum.retirementRouter"),
      retireDeadlineSeconds: deadline,
    },
    solana: { cluster, genesisHash: solanaKey(sol.genesisHash, "solana.genesisHash") },
    gateway: { programId: solanaKey(gw.programId, "gateway.programId"), attesters, threshold },
    attesterUrls: list(raw.attesterUrls, "attesterUrls").map((u, i) => str(u, `attesterUrls[${i}]`)),
    routes: list(raw.routes, "routes").map((r, i) => parseRoute(r, `routes[${i}]`)),
    testMint: list(raw.testMint ?? [], "testMint").map((m, i) => {
      if (!isObject(m)) return fail(`testMint[${i}] is not an object`);
      return { contract: ethAddress(m.contract, `testMint[${i}].contract`), standard: standard(m.standard, `testMint[${i}].standard`) };
    }),
  };
}

export const sourceOf = (d: MigrationDeployment, r: DeploymentRoute, tokenId: bigint): SourceToken => ({
  chainId: BigInt(d.ethereum.chainId),
  contract: r.contract,
  standard: r.standard,
  tokenId,
});

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((b) => parseInt(b, 16)));

export interface ApprovedPiece {
  route: DeploymentRoute;
  piece: DeploymentPiece;
  setIndex: number;
  /** The Merkle proof of the piece's leaf in its set. */
  proof: Uint8Array[];
  contentSha256: Uint8Array;
}

/** The metadata the creator approved for `tokenId` on `route`, with its proof; null when none was approved. */
export function approvedPiece(d: MigrationDeployment, r: DeploymentRoute, tokenId: bigint): ApprovedPiece | null {
  const route = new PublicKey(r.route).toBytes();
  for (const set of r.sets) {
    const at = set.pieces.findIndex((p) => BigInt(p.tokenId) === tokenId);
    if (at < 0) continue;
    const leaves = set.pieces.map((p) =>
      metadataLeafHash({ route, source: sourceOf(d, r, BigInt(p.tokenId)), name: p.name, uri: p.uri, contentHash: hex(p.contentSha256) }),
    );
    const piece = set.pieces[at];
    return { route: r, piece, setIndex: set.index, proof: merkleProof(leaves, at), contentSha256: hex(piece.contentSha256) };
  }
  return null;
}

export const findRoute = (d: MigrationDeployment, route: string): DeploymentRoute | undefined => d.routes.find((r) => r.route === route);
